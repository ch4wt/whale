package billingexpr

import (
	"fmt"
	"math"

	"github.com/expr-lang/expr/ast"
)

// UsesFixedPricing includes unselected branches, even when compilation later
// optimizes them away. Hosts use it to reject unsupported billing entrances.
func UsesFixedPricing(expression string) bool {
	return UsesFixedPricingByHash(expression, ExprHashString(expression))
}

// UsesFixedPricingByHash avoids hashing an expression already in a snapshot.
func UsesFixedPricingByHash(expression, hash string) bool {
	entry, err := compileEntryFromCacheByHash(expression, hash)
	return err == nil && entry.fixedPricing
}

func isFixedOrMeteredFunction(name string) bool {
	switch name {
	case "fixed", "per_1k_requests", "per_1k_pages", "per_10k_chars", "per_audio_hour":
		return true
	default:
		return false
	}
}

func meteredFunctionToBillingUnit(name string) (BillingUnit, bool) {
	switch name {
	case "per_1k_requests":
		return BillingUnitPer1KReqs, true
	case "per_1k_pages":
		return BillingUnitPer1KPages, true
	case "per_10k_chars":
		return BillingUnitPer10KChars, true
	case "per_audio_hour":
		return BillingUnitPerAudioHour, true
	default:
		return "", false
	}
}

// InspectBillingUnit inspects an expression's AST to determine its primary
// structured billing unit and (when unambiguous) unit price.
func InspectBillingUnit(expression string) (BillingUnit, *float64) {
	entry, err := compileEntryFromCacheByHash(expression, ExprHashString(expression))
	if err != nil {
		return BillingUnitToken, nil
	}
	if entry.detectedUnit != "" {
		return entry.detectedUnit, entry.detectedUnitPrice
	}
	return BillingUnitToken, nil
}

func detectPrimaryBillingUnit(node ast.Node) (BillingUnit, *float64) {
	var foundUnit BillingUnit
	var foundPrice *float64
	ast.Find(node, func(part ast.Node) bool {
		call, ok := part.(*ast.CallNode)
		if !ok || len(call.Arguments) != 1 {
			return false
		}
		fn, ok := call.Callee.(*ast.IdentifierNode)
		if !ok {
			return false
		}
		if unit, isMetered := meteredFunctionToBillingUnit(fn.Value); isMetered {
			foundUnit = unit
			if v, ok := requestRuleNumber(call.Arguments[0]); ok {
				val := v
				foundPrice = &val
			}
			return true
		}
		if fn.Value == "fixed" && foundUnit == "" {
			foundUnit = BillingUnitRequest
			if v, ok := requestRuleNumber(call.Arguments[0]); ok {
				val := v
				foundPrice = &val
			}
		}
		return false
	})
	if foundUnit == "" {
		return BillingUnitToken, nil
	}
	return foundUnit, foundPrice
}

func containsPricingMarker(node ast.Node) bool {
	return ast.Find(node, func(part ast.Node) bool {
		identifier, ok := part.(*ast.IdentifierNode)
		return ok && (identifier.Value == "tier" || isFixedOrMeteredFunction(identifier.Value))
	}) != nil
}

func isRequestPriceMultiplier(node ast.Node) bool {
	if identifier, ok := node.(*ast.IdentifierNode); ok && identifier.Value == "image_count" {
		return true
	}
	conditional, ok := node.(*ast.ConditionalNode)
	if !ok || !usesRequestProbe(conditional.Cond) || containsPricingMarker(conditional.Cond) {
		return false
	}
	multiplier, multiplierOK := requestRuleNumber(conditional.Exp1)
	fallback, fallbackOK := requestRuleNumber(conditional.Exp2)
	return multiplierOK && fallbackOK && fallback == 1 && multiplier >= 0 && !math.IsNaN(multiplier) && !math.IsInf(multiplier, 0)
}

// validateFixedPricingTree enforces one pricing leaf per execution. Without
// this invariant, adding two tiers or multiplying a fixed/metered price by
// tokens would make both the request charge and its billing-unit trace ambiguous.
func validateFixedPricingTree(node ast.Node) error {
	switch part := node.(type) {
	case *ast.ConditionalNode:
		if containsPricingMarker(part.Cond) {
			break
		}
		if err := validateFixedPricingTree(part.Exp1); err != nil {
			return err
		}
		return validateFixedPricingTree(part.Exp2)
	case *ast.BinaryNode:
		if part.Operator != "*" {
			break
		}
		if isRequestPriceMultiplier(part.Right) {
			return validateFixedPricingTree(part.Left)
		}
		if isRequestPriceMultiplier(part.Left) {
			return validateFixedPricingTree(part.Right)
		}
	case *ast.CallNode:
		callee, ok := part.Callee.(*ast.IdentifierNode)
		if !ok || callee.Value != "tier" || len(part.Arguments) != 2 || containsPricingMarker(part.Arguments[0]) {
			break
		}
		price := part.Arguments[1]
		call, ok := price.(*ast.CallNode)
		if ok {
			function, direct := call.Callee.(*ast.IdentifierNode)
			if direct && isFixedOrMeteredFunction(function.Value) && len(call.Arguments) == 1 {
				amount, literal := requestRuleNumber(call.Arguments[0])
				if literal && amount >= 0 && !math.IsNaN(amount) && !math.IsInf(amount*1_000_000, 0) {
					return nil
				}
				return fmt.Errorf("%s price must be a finite, non-negative numeric literal with a finite v1 value", function.Value)
			}
		}
		if !containsPricingMarker(price) {
			return nil
		}
	}
	return fmt.Errorf("fixed/metered pricing requires tier(name, fixed|per_1k_requests|per_1k_pages|per_10k_chars|per_audio_hour(amount)) leaves, conditional tiers and request multipliers; token and fixed/metered charges cannot be combined in one leaf")
}
