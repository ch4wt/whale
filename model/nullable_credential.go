package model

import (
	"context"
	"fmt"
	"reflect"

	"gorm.io/gorm"
	"gorm.io/gorm/schema"
)

// nullableCredential keeps the application's string API while storing unbound
// credentials as SQL NULL, including root and seed accounts.
type nullableCredential struct{}

func init() { schema.RegisterSerializer("nullableCredential", nullableCredential{}) }

func (nullableCredential) Scan(ctx context.Context, field *schema.Field, dst reflect.Value, dbValue any) error {
	value := ""
	switch v := dbValue.(type) {
	case nil:
	case string:
		value = v
	case []byte:
		value = string(v)
	default:
		return fmt.Errorf("invalid credential database type %T", dbValue)
	}
	return field.Set(ctx, dst, value)
}

func (nullableCredential) Value(_ context.Context, _ *schema.Field, _ reflect.Value, value any) (any, error) {
	if value == "" {
		return nil, nil
	}
	return value, nil
}

func (user *User) BeforeSave(tx *gorm.DB) error {
	user.Email = NormalizeEmail(user.Email)
	if user.Phone != nil && *user.Phone == "" {
		user.Phone = nil
	}
	if user.WeChatUnionId != nil && *user.WeChatUnionId == "" {
		user.WeChatUnionId = nil
	}
	if values, ok := tx.Statement.Dest.(map[string]any); ok {
		for _, column := range []string{"email", "phone", "wechat_unionid", "wechat_openid"} {
			if value, exists := values[column]; exists && value == "" {
				values[column] = nil
			}
		}
	}
	return nil
}
