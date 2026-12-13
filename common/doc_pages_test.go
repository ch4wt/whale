package common

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func buildTestZipBytes(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range files {
		w, err := zw.Create(name)
		require.NoError(t, err)
		_, err = w.Write(content)
		require.NoError(t, err)
	}
	require.NoError(t, zw.Close())
	return buf.Bytes()
}

func buildTestTIFF(t *testing.T, pages int, circular bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	// Little-endian TIFF header: "II", 42, first IFD at offset 8.
	buf.Write([]byte{'I', 'I'})
	require.NoError(t, binary.Write(&buf, binary.LittleEndian, uint16(42)))
	require.NoError(t, binary.Write(&buf, binary.LittleEndian, uint32(8)))

	for i := range pages {
		// Each minimal IFD: entryCount=0 (2 bytes) + nextIFDOffset (4 bytes) = 6 bytes.
		require.NoError(t, binary.Write(&buf, binary.LittleEndian, uint16(0)))
		var next uint32
		if i+1 < pages {
			next = uint32(8 + (i+1)*6)
		} else if circular {
			next = 8 // Cycle back to first IFD.
		}
		require.NoError(t, binary.Write(&buf, binary.LittleEndian, next))
	}
	return buf.Bytes()
}

func TestInspectFilesUploadForOCR(t *testing.T) {
	t.Run("PDF uncompressed ignores /Pages and incremental updates", func(t *testing.T) {
		pdf := strings.Join([]string{
			"%PDF-1.4",
			"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
			"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>\nendobj",
			"3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj",
			"4 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj",
			"5 0 obj\n<< /Type /Page /Parent 2 0 R /PageMode /UseNone >>\nendobj",
			// Incremental revision rewrites object 4 (still 3 unique pages total).
			"4 0 obj\n<< /Type /Page /Parent 2 0 R /Rotate 90 >>\nendobj",
		}, "\n")

		res, err := InspectFilesUploadForOCR("rich_layout_recognition", "report.pdf", "application/pdf", int64(len(pdf)), bytes.NewReader([]byte(pdf)))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, "pdf", res.Kind)
		assert.Equal(t, 3, res.Pages)
	})

	t.Run("PDF with FlateDecode ObjStm", func(t *testing.T) {
		objStmPlain := []byte("<< /Type /Page /Parent 2 0 R >><< /Type /Page /Parent 2 0 R >>")
		var compressed bytes.Buffer
		zw := zlib.NewWriter(&compressed)
		_, err := zw.Write(objStmPlain)
		require.NoError(t, err)
		require.NoError(t, zw.Close())

		var pdf bytes.Buffer
		pdf.WriteString("%PDF-1.5\n")
		pdf.WriteString("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n")
		pdf.WriteString("2 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n")
		fmt.Fprintf(&pdf, "3 0 obj\n<< /Type /ObjStm /N 2 /First 0 /Filter /FlateDecode /Length %d >>\nstream\n", compressed.Len())
		pdf.Write(compressed.Bytes())
		pdf.WriteString("\nendstream\nendobj\n")

		res, err := InspectFilesUploadForOCR("text_recognition", "compressed.pdf", "application/pdf", int64(pdf.Len()), bytes.NewReader(pdf.Bytes()))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, 2, res.Pages)
	})

	t.Run("PDF ignores user_data purpose and rejects forged oversized /Count", func(t *testing.T) {
		forged := "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 99999999 >>\nendobj\n"
		res, err := InspectFilesUploadForOCR("user_data", "report.pdf", "application/pdf", int64(len(forged)), bytes.NewReader([]byte(forged)))
		require.NoError(t, err)
		assert.False(t, res.RequiresOCR)

		_, err = InspectFilesUploadForOCR("rich_layout_recognition", "report.pdf", "application/pdf", int64(len(forged)), bytes.NewReader([]byte(forged)))
		require.ErrorIs(t, err, ErrDocumentOCRPagesOutOfRange)
	})

	t.Run("PPTX counts slide XML entries", func(t *testing.T) {
		pptx := buildTestZipBytes(t, map[string][]byte{
			"[Content_Types].xml":       []byte(`<Types/>`),
			"ppt/presentation.xml":      []byte(`<p:presentation/>`),
			"ppt/slides/slide1.xml":     []byte(`<p:sld/>`),
			"ppt/slides/slide2.xml":     []byte(`<p:sld/>`),
			"ppt/slides/slide3.xml":     []byte(`<p:sld/>`),
			"ppt/slides/slide4.xml":     []byte(`<p:sld/>`),
			"ppt/notesSlides/note1.xml": []byte(`<p:notes/>`),
		})
		res, err := InspectFilesUploadForOCR("rich_layout_recognition", "deck.pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation", int64(len(pptx)), bytes.NewReader(pptx))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, "pptx", res.Kind)
		assert.Equal(t, 4, res.Pages)
	})

	t.Run("DOCX prefers docProps/app.xml Pages and falls back to document.xml breaks", func(t *testing.T) {
		docxWithMeta := buildTestZipBytes(t, map[string][]byte{
			"docProps/app.xml":  []byte(`<?xml version="1.0"?><Properties><Pages>7</Pages></Properties>`),
			"word/document.xml": []byte(`<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>`),
		})
		res, err := InspectFilesUploadForOCR("text_recognition", "contract.docx", "", int64(len(docxWithMeta)), bytes.NewReader(docxWithMeta))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, "docx", res.Kind)
		assert.Equal(t, 7, res.Pages)

		docxBreaks := buildTestZipBytes(t, map[string][]byte{
			"word/document.xml": []byte(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>P1</w:t><w:lastRenderedPageBreak/><w:t>P2</w:t><w:br w:type="page"/><w:t>P3</w:t></w:r></w:p></w:body></w:document>`),
		})
		res, err = InspectFilesUploadForOCR("rich_layout_recognition", "contract.docx", "", int64(len(docxBreaks)), bytes.NewReader(docxBreaks))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, 3, res.Pages)

		docxForged := buildTestZipBytes(t, map[string][]byte{
			"docProps/app.xml":  []byte(`<?xml version="1.0"?><Properties><Pages>9999999</Pages></Properties>`),
			"word/document.xml": []byte(`<w:document/>`),
		})
		_, err = InspectFilesUploadForOCR("rich_layout_recognition", "forged.docx", "", int64(len(docxForged)), bytes.NewReader(docxForged))
		require.ErrorIs(t, err, ErrDocumentOCRPagesOutOfRange)
	})

	t.Run("Images only bill when purpose is explicit and not user_data", func(t *testing.T) {
		pngMagic := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}

		// Omitted purpose on images defaults to user_data (vision), free of OCR charge.
		res, err := InspectFilesUploadForOCR("", "photo.png", "image/png", int64(len(pngMagic)), bytes.NewReader(pngMagic))
		require.NoError(t, err)
		assert.False(t, res.RequiresOCR)
		assert.Equal(t, "image", res.Kind)

		res, err = InspectFilesUploadForOCR("user_data", "photo.png", "image/png", int64(len(pngMagic)), bytes.NewReader(pngMagic))
		require.NoError(t, err)
		assert.False(t, res.RequiresOCR)

		res, err = InspectFilesUploadForOCR("rich_layout_recognition", "scan.png", "image/png", int64(len(pngMagic)), bytes.NewReader(pngMagic))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, 1, res.Pages)

		tiff3 := buildTestTIFF(t, 3, false)
		res, err = InspectFilesUploadForOCR("text_recognition", "scan.tiff", "image/tiff", int64(len(tiff3)), bytes.NewReader(tiff3))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, 3, res.Pages)

		tiffLoop := buildTestTIFF(t, 2, true)
		res, err = InspectFilesUploadForOCR("text_recognition", "loop.tiff", "image/tiff", int64(len(tiffLoop)), bytes.NewReader(tiffLoop))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, 2, res.Pages)
	})

	t.Run("Magic bytes defeat spoofed filename extension and xlsx stays user_data", func(t *testing.T) {
		pdf := []byte("%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\n")
		res, err := InspectFilesUploadForOCR("rich_layout_recognition", "disguised.txt", "text/plain", int64(len(pdf)), bytes.NewReader(pdf))
		require.NoError(t, err)
		assert.True(t, res.RequiresOCR)
		assert.Equal(t, "pdf", res.Kind)
		assert.Equal(t, 2, res.Pages)

		xlsx := buildTestZipBytes(t, map[string][]byte{
			"xl/workbook.xml": []byte(`<workbook/>`),
		})
		res, err = InspectFilesUploadForOCR("rich_layout_recognition", "sheet.xlsx", "", int64(len(xlsx)), bytes.NewReader(xlsx))
		require.NoError(t, err)
		assert.False(t, res.RequiresOCR)
	})
}
