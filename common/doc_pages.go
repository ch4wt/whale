package common

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	// MaxDocumentOCRPages bounds the locally parsed or upstream-reported page
	// count before it enters quota math (see .agents/rules/billing.md).
	// DeepSeek's Files/OCR APIs cap uploads at 1,000 pages; 10,000 gives ample
	// headroom for compatible upstreams while blocking overflow/forged values.
	MaxDocumentOCRPages = 10_000

	maxDocumentInspectBytes = 64 << 20 // 64 MiB (DeepSeek Files API limit)
	maxPDFObjStmSingleBytes = 16 << 20 // 16 MiB per decompressed object stream
	maxPDFObjStmTotalBytes  = 64 << 20 // 64 MiB total decompressed object streams
	maxDocxAppXMLBytes      = 1 << 20  // 1 MiB
	maxDocxDocumentXMLBytes = 16 << 20 // 16 MiB
	docxFallbackRunesPerPg  = 2000
)

var (
	// ErrDocumentOCRPagesOutOfRange indicates a parsed page count exceeded MaxDocumentOCRPages.
	ErrDocumentOCRPagesOutOfRange = errors.New("document page count exceeds limit")

	pdfObjHeaderRe    = regexp.MustCompile(`(?m)(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b`)
	pdfTypePageRe     = regexp.MustCompile(`/Type\s*/Page(?:[^a-zA-Z0-9]|$)`)
	pdfPagesTreeCount = regexp.MustCompile(`/Type\s*/Pages\b[\s\S]{0,1000}?/Count\s+(\d+)`)
	pdfPagesCountOnly = regexp.MustCompile(`/Count\s+(\d+)`)
	pdfRootPagesRefRe = regexp.MustCompile(`/Type\s*/Catalog\b[\s\S]{0,1000}?/Pages\s+(\d+)\s+(\d+)\s+R`)
)

// FileOCRInspection holds the local classification and page-count result for
// a POST /v1/files multipart upload.
type FileOCRInspection struct {
	Purpose     string
	Kind        string // "pdf", "docx", "pptx", "doc", "ppt", "image", "other"
	RequiresOCR bool
	Pages       int
}

// InspectFilesUploadForOCR inspects a multipart file upload and determines
// whether DeepSeek Files API OCR / file-parsing billing applies and how many
// pages will be billed. It always rewinds file back to offset 0 when possible.
func InspectFilesUploadForOCR(purpose, filename, contentType string, size int64, file io.ReadSeeker) (FileOCRInspection, error) {
	normalizedPurpose := strings.TrimSpace(strings.ToLower(purpose))
	result := FileOCRInspection{
		Purpose: normalizedPurpose,
		Kind:    "other",
	}
	if file == nil {
		return result, nil
	}
	defer func() {
		_, _ = file.Seek(0, io.SeekStart)
	}()

	var sniff [8192]byte
	n, readErr := io.ReadFull(file, sniff[:])
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return result, fmt.Errorf("failed to inspect uploaded file: %w", readErr)
	}
	header := sniff[:n]
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return result, fmt.Errorf("failed to rewind uploaded file: %w", err)
	}

	ext := strings.ToLower(filepath.Ext(filename))
	mimeType := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))

	kind, zipReader := classifyUploadedFileKind(header, ext, mimeType, size, file)
	result.Kind = kind

	// user_data never triggers document OCR billing. For images, DeepSeek's
	// Anthropic-compatible endpoint defaults an omitted purpose to user_data.
	if normalizedPurpose == "user_data" {
		return result, nil
	}
	if kind == "image" && normalizedPurpose == "" {
		return result, nil
	}

	switch kind {
	case "pdf":
		result.RequiresOCR = true
		pages, err := countPDFPages(file)
		if err != nil {
			return result, err
		}
		result.Pages = pages
	case "docx":
		result.RequiresOCR = true
		pages, err := countDOCXPages(zipReader, file, size)
		if err != nil {
			return result, err
		}
		result.Pages = pages
	case "pptx":
		result.RequiresOCR = true
		pages, err := countPPTXPages(zipReader, file, size)
		if err != nil {
			return result, err
		}
		result.Pages = pages
	case "doc", "ppt":
		result.RequiresOCR = true
		result.Pages = 1
	case "image":
		result.RequiresOCR = true
		pages, err := countImagePages(header, file)
		if err != nil {
			return result, err
		}
		result.Pages = pages
	default:
		result.RequiresOCR = false
	}

	if result.RequiresOCR {
		if result.Pages < 1 {
			result.Pages = 1
		}
		if result.Pages > MaxDocumentOCRPages {
			return result, fmt.Errorf("%w: %d exceeds max %d pages", ErrDocumentOCRPagesOutOfRange, result.Pages, MaxDocumentOCRPages)
		}
	}
	return result, nil
}

func classifyUploadedFileKind(header []byte, ext, mimeType string, size int64, file io.ReadSeeker) (string, *zip.Reader) {
	// Magic byte detection takes priority so mismatched filenames cannot bypass OCR billing.
	if bytes.Contains(header[:min(len(header), 1024)], []byte("%PDF-")) {
		return "pdf", nil
	}
	if isImageMagic(header) {
		return "image", nil
	}
	if isZIPMagic(header) {
		if zr, err := openZipReader(file, size); err == nil {
			if kind := classifyOfficeZipKind(zr); kind != "" {
				return kind, zr
			}
		}
	}

	switch ext {
	case ".pdf":
		return "pdf", nil
	case ".docx":
		return "docx", nil
	case ".pptx":
		return "pptx", nil
	case ".doc":
		return "doc", nil
	case ".ppt":
		return "ppt", nil
	case ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tif", ".tiff":
		return "image", nil
	}

	switch {
	case mimeType == "application/pdf":
		return "pdf", nil
	case mimeType == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		return "docx", nil
	case mimeType == "application/vnd.openxmlformats-officedocument.presentationml.presentation":
		return "pptx", nil
	case mimeType == "application/msword":
		return "doc", nil
	case mimeType == "application/vnd.ms-powerpoint":
		return "ppt", nil
	case strings.HasPrefix(mimeType, "image/"):
		return "image", nil
	}
	return "other", nil
}

func isZIPMagic(header []byte) bool {
	return len(header) >= 4 && header[0] == 'P' && header[1] == 'K' &&
		((header[2] == 0x03 && header[3] == 0x04) || (header[2] == 0x05 && header[3] == 0x06))
}

func isImageMagic(header []byte) bool {
	if len(header) >= 8 && bytes.Equal(header[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
		return true
	}
	if len(header) >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF {
		return true
	}
	if len(header) >= 6 && (bytes.Equal(header[:6], []byte("GIF87a")) || bytes.Equal(header[:6], []byte("GIF89a"))) {
		return true
	}
	if len(header) >= 12 && bytes.Equal(header[:4], []byte("RIFF")) && bytes.Equal(header[8:12], []byte("WEBP")) {
		return true
	}
	if len(header) >= 2 && header[0] == 'B' && header[1] == 'M' {
		return true
	}
	if isTIFFMagic(header) {
		return true
	}
	return false
}

func isTIFFMagic(header []byte) bool {
	if len(header) < 4 {
		return false
	}
	return (header[0] == 'I' && header[1] == 'I' && header[2] == 42 && header[3] == 0) ||
		(header[0] == 'M' && header[1] == 'M' && header[2] == 0 && header[3] == 42)
}

func openZipReader(file io.ReadSeeker, size int64) (*zip.Reader, error) {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	defer func() { _, _ = file.Seek(0, io.SeekStart) }()

	if ra, ok := file.(io.ReaderAt); ok && size > 0 && size <= maxDocumentInspectBytes {
		return zip.NewReader(ra, size)
	}
	data, err := io.ReadAll(io.LimitReader(file, maxDocumentInspectBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maxDocumentInspectBytes {
		return nil, fmt.Errorf("file size exceeds %d bytes limit", maxDocumentInspectBytes)
	}
	return zip.NewReader(bytes.NewReader(data), int64(len(data)))
}

func classifyOfficeZipKind(zr *zip.Reader) string {
	if zr == nil {
		return ""
	}
	var hasWord, hasPPT, hasNonOCR bool
	for _, f := range zr.File {
		name := strings.ToLower(f.Name)
		switch {
		case name == "word/document.xml":
			hasWord = true
		case name == "ppt/presentation.xml" || (strings.HasPrefix(name, "ppt/slides/slide") && strings.HasSuffix(name, ".xml")):
			hasPPT = true
		case name == "xl/workbook.xml" || name == "meta-inf/container.xml":
			hasNonOCR = true
		}
	}
	switch {
	case hasWord:
		return "docx"
	case hasPPT:
		return "pptx"
	case hasNonOCR:
		return "other"
	default:
		return ""
	}
}

func readBoundedZipFile(f *zip.File, maxBytes int64) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("zip entry %s exceeds %d bytes limit", f.Name, maxBytes)
	}
	return data, nil
}

func countPPTXPages(zr *zip.Reader, file io.ReadSeeker, size int64) (int, error) {
	if zr == nil {
		var err error
		zr, err = openZipReader(file, size)
		if err != nil {
			// Synthetic/non-zip .pptx bytes: fall back to 1 page so upstream can validate.
			return 1, nil
		}
	}

	slideCount := 0
	var presFile *zip.File
	for _, f := range zr.File {
		name := strings.ToLower(f.Name)
		if strings.HasPrefix(name, "ppt/slides/slide") && strings.HasSuffix(name, ".xml") {
			numStr := strings.TrimSuffix(strings.TrimPrefix(name, "ppt/slides/slide"), ".xml")
			if numStr != "" && isDigitsOnly(numStr) {
				slideCount++
			}
		} else if name == "ppt/presentation.xml" {
			presFile = f
		}
	}
	if slideCount > 0 {
		if slideCount > MaxDocumentOCRPages {
			return 0, fmt.Errorf("%w: pptx has %d slides", ErrDocumentOCRPagesOutOfRange, slideCount)
		}
		return slideCount, nil
	}
	if presFile != nil {
		data, err := readBoundedZipFile(presFile, maxDocxDocumentXMLBytes)
		if err == nil {
			n := bytes.Count(data, []byte("<p:sldId ")) + bytes.Count(data, []byte("<sldId "))
			if n > MaxDocumentOCRPages {
				return 0, fmt.Errorf("%w: pptx has %d slides", ErrDocumentOCRPagesOutOfRange, n)
			}
			if n > 0 {
				return n, nil
			}
		}
	}
	return 1, nil
}

func countDOCXPages(zr *zip.Reader, file io.ReadSeeker, size int64) (int, error) {
	if zr == nil {
		var err error
		zr, err = openZipReader(file, size)
		if err != nil {
			return 1, nil
		}
	}

	var appFile, docFile *zip.File
	for _, f := range zr.File {
		switch strings.ToLower(f.Name) {
		case "docprops/app.xml":
			appFile = f
		case "word/document.xml":
			docFile = f
		}
	}

	if appFile != nil {
		if data, err := readBoundedZipFile(appFile, maxDocxAppXMLBytes); err == nil {
			var props struct {
				Pages int `xml:"Pages"`
			}
			if xmlErr := xml.Unmarshal(data, &props); xmlErr == nil && props.Pages > 0 {
				if props.Pages > MaxDocumentOCRPages {
					return 0, fmt.Errorf("%w: docx metadata reports %d pages", ErrDocumentOCRPagesOutOfRange, props.Pages)
				}
				return props.Pages, nil
			}
		}
	}

	if docFile != nil {
		data, err := readBoundedZipFile(docFile, maxDocxDocumentXMLBytes)
		if err != nil {
			return 1, nil
		}
		pages, parseErr := countDOCXPagesFromDocumentXML(data)
		if parseErr != nil {
			return 0, parseErr
		}
		return pages, nil
	}

	return 1, nil
}

func countDOCXPagesFromDocumentXML(data []byte) (int, error) {
	decoder := xml.NewDecoder(bytes.NewReader(data))
	breaks := 0
	var runes int64
	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return 1, nil
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "lastRenderedPageBreak":
				breaks++
			case "br":
				for _, attr := range t.Attr {
					if attr.Name.Local == "type" && strings.EqualFold(attr.Value, "page") {
						breaks++
						break
					}
				}
			}
		case xml.CharData:
			runes += int64(utf8.RuneCount(t))
		}
	}

	if breaks > 0 {
		pages := breaks + 1
		if pages > MaxDocumentOCRPages {
			return 0, fmt.Errorf("%w: docx has %d page breaks", ErrDocumentOCRPagesOutOfRange, pages)
		}
		return pages, nil
	}

	if runes > docxFallbackRunesPerPg {
		estimated := int((runes + docxFallbackRunesPerPg - 1) / docxFallbackRunesPerPg)
		if estimated > MaxDocumentOCRPages {
			return 0, fmt.Errorf("%w: docx estimated %d pages", ErrDocumentOCRPagesOutOfRange, estimated)
		}
		return estimated, nil
	}
	return 1, nil
}

func countPDFPages(file io.ReadSeeker) (int, error) {
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return 1, err
	}
	data, err := io.ReadAll(io.LimitReader(file, maxDocumentInspectBytes+1))
	if err != nil {
		return 1, fmt.Errorf("failed to read PDF: %w", err)
	}
	if len(data) > maxDocumentInspectBytes {
		return 0, fmt.Errorf("PDF exceeds %d bytes limit", maxDocumentInspectBytes)
	}

	type pdfObj struct {
		num  string
		body []byte
	}
	// Keep the latest definition of each indirect object so incremental PDF
	// updates overwrite prior revisions instead of double-counting pages.
	latestObjs := make(map[string][]byte)
	matches := pdfObjHeaderRe.FindAllSubmatchIndex(data, -1)
	var ordered []pdfObj

	for i, m := range matches {
		objNum := string(data[m[2]:m[3]])
		genNum := string(data[m[4]:m[5]])
		key := objNum + " " + genNum
		start := m[1]
		end := len(data)
		if i+1 < len(matches) {
			end = matches[i+1][0]
		}
		chunk := data[start:end]
		if endIdx := bytes.Index(chunk, []byte("endobj")); endIdx >= 0 {
			chunk = chunk[:endIdx]
		}
		if _, seen := latestObjs[key]; !seen {
			ordered = append(ordered, pdfObj{num: key})
		}
		latestObjs[key] = chunk
	}

	leafPages := 0
	var rootPagesObjKey string
	var catalogDicts [][]byte
	var objStmDicts [][]byte

	for _, entry := range ordered {
		body := latestObjs[entry.num]
		dict := pdfObjectDictionaryPrefix(body)
		if pdfTypePageRe.Match(dict) {
			leafPages++
		}
		if bytes.Contains(dict, []byte("/Catalog")) {
			catalogDicts = append(catalogDicts, dict)
		}
		if bytes.Contains(dict, []byte("/ObjStm")) {
			objStmDicts = append(objStmDicts, body)
		}
	}

	// Decompress PDF 1.5+ /ObjStm streams for leaf /Page objects when present.
	decompressedTotal := int64(0)
	for _, stmBody := range objStmDicts {
		if decompressedTotal >= maxPDFObjStmTotalBytes {
			break
		}
		inflated, used := inflatePDFObjectStream(stmBody, maxPDFObjStmTotalBytes-decompressedTotal)
		decompressedTotal += used
		if len(inflated) == 0 {
			continue
		}
		leafPages += countPDFObjStmPages(inflated, &catalogDicts)
	}

	if leafPages > MaxDocumentOCRPages {
		return 0, fmt.Errorf("%w: pdf has %d pages", ErrDocumentOCRPagesOutOfRange, leafPages)
	}
	if leafPages > 0 {
		return leafPages, nil
	}

	// Encrypted or stream-only PDFs may hide individual /Page objects while keeping
	// the /Pages tree /Count readable in the catalog tree.
	for _, dict := range catalogDicts {
		if m := pdfRootPagesRefRe.FindSubmatch(dict); len(m) == 3 {
			rootPagesObjKey = string(m[1]) + " " + string(m[2])
		}
	}
	if rootPagesObjKey != "" {
		if rootBody, ok := latestObjs[rootPagesObjKey]; ok {
			if m := pdfPagesCountOnly.FindSubmatch(pdfObjectDictionaryPrefix(rootBody)); len(m) == 2 {
				if n, convErr := strconv.Atoi(string(m[1])); convErr == nil && n > 0 {
					if n > MaxDocumentOCRPages {
						return 0, fmt.Errorf("%w: pdf catalog reports %d pages", ErrDocumentOCRPagesOutOfRange, n)
					}
					return n, nil
				}
			}
		}
	}

	maxCount := 0
	for _, entry := range ordered {
		dict := pdfObjectDictionaryPrefix(latestObjs[entry.num])
		if m := pdfPagesTreeCount.FindSubmatch(dict); len(m) == 2 {
			if n, convErr := strconv.Atoi(string(m[1])); convErr == nil && n > maxCount {
				maxCount = n
			}
		}
	}
	if maxCount > MaxDocumentOCRPages {
		return 0, fmt.Errorf("%w: pdf reports %d pages", ErrDocumentOCRPagesOutOfRange, maxCount)
	}
	if maxCount > 0 {
		return maxCount, nil
	}
	return 1, nil
}

func findPDFStreamBounds(body []byte) (dictEnd int, streamStart int, ok bool) {
	// Limit dictionary search so we do not scan huge non-stream dictionaries needlessly.
	search := body
	if len(search) > 16*1024 {
		search = search[:16*1024]
	}
	offset := 0
	for {
		idx := bytes.Index(search[offset:], []byte("stream"))
		if idx < 0 {
			return 0, 0, false
		}
		pos := offset + idx
		// Require "stream" to be preceded by ">>" (modulo whitespace) and followed by \r\n or \n.
		after := pos + len("stream")
		lineBreakLen := 0
		if after+1 < len(body) && body[after] == '\r' && body[after+1] == '\n' {
			lineBreakLen = 2
		} else if after < len(body) && (body[after] == '\n' || body[after] == '\r') {
			lineBreakLen = 1
		}
		if lineBreakLen > 0 {
			prefix := bytes.TrimRight(body[:pos], " \t\r\n")
			if bytes.HasSuffix(prefix, []byte(">>")) {
				return pos, after + lineBreakLen, true
			}
		}
		offset = pos + len("stream")
	}
}

func pdfObjectDictionaryPrefix(body []byte) []byte {
	if dictEnd, _, ok := findPDFStreamBounds(body); ok {
		return body[:dictEnd]
	}
	return body
}

func inflatePDFObjectStream(objBody []byte, remainingBudget int64) ([]byte, int64) {
	if !bytes.Contains(pdfObjectDictionaryPrefix(objBody), []byte("/FlateDecode")) {
		return nil, 0
	}
	_, start, ok := findPDFStreamBounds(objBody)
	if !ok {
		return nil, 0
	}
	endRel := bytes.Index(objBody[start:], []byte("endstream"))
	var rawStream []byte
	if endRel >= 0 {
		rawStream = objBody[start : start+endRel]
	} else {
		rawStream = objBody[start:]
	}
	zr, err := zlib.NewReader(bytes.NewReader(rawStream))
	if err != nil {
		return nil, 0
	}
	defer zr.Close()

	capBytes := min(int64(maxPDFObjStmSingleBytes), remainingBudget)
	if capBytes <= 0 {
		return nil, 0
	}
	inflated, err := io.ReadAll(io.LimitReader(zr, capBytes+1))
	if err != nil || int64(len(inflated)) > capBytes {
		return nil, int64(len(inflated))
	}
	return inflated, int64(len(inflated))
}

func countPDFObjStmPages(inflated []byte, catalogDicts *[][]byte) int {
	// An ObjStm stores "objNum offset ..." pairs followed by dictionaries; only inspect dictionaries.
	matches := pdfTypePageRe.FindAllIndex(inflated, -1)
	count := len(matches)
	if bytes.Contains(inflated, []byte("/Catalog")) {
		*catalogDicts = append(*catalogDicts, inflated)
	}
	return count
}

func countImagePages(header []byte, file io.ReadSeeker) (int, error) {
	if !isTIFFMagic(header) {
		return 1, nil
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return 1, nil
	}
	data, err := io.ReadAll(io.LimitReader(file, maxDocumentInspectBytes+1))
	if err != nil || len(data) < 8 || len(data) > maxDocumentInspectBytes {
		return 1, nil
	}

	var order binary.ByteOrder
	switch {
	case data[0] == 'I' && data[1] == 'I' && data[2] == 42 && data[3] == 0:
		order = binary.LittleEndian
	case data[0] == 'M' && data[1] == 'M' && data[2] == 0 && data[3] == 42:
		order = binary.BigEndian
	default:
		return 1, nil
	}

	offset := uint64(order.Uint32(data[4:8]))
	visited := make(map[uint64]struct{})
	pages := 0
	for offset != 0 {
		if _, seen := visited[offset]; seen {
			break
		}
		visited[offset] = struct{}{}
		if offset+2 > uint64(len(data)) {
			break
		}
		entryCount := uint64(order.Uint16(data[offset : offset+2]))
		nextOffsetPos := offset + 2 + entryCount*12
		if nextOffsetPos+4 > uint64(len(data)) {
			break
		}
		pages++
		if pages > MaxDocumentOCRPages {
			return 0, fmt.Errorf("%w: tiff has >%d pages", ErrDocumentOCRPagesOutOfRange, MaxDocumentOCRPages)
		}
		offset = uint64(order.Uint32(data[nextOffsetPos : nextOffsetPos+4]))
	}
	if pages == 0 {
		return 1, nil
	}
	return pages, nil
}

func isDigitsOnly(s string) bool {
	if s == "" {
		return false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
