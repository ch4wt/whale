package model

import (
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

// Run after AutoMigrate. Conflicts stop startup without merging identities or
// renumbering existing owners. Empty legacy identifiers remain unclaimed.
func MigrateUserIdentities(db *gorm.DB) error {
	var conflicts int64
	if err := db.Raw("SELECT COUNT(*) FROM (SELECT LOWER(TRIM(email)) FROM users WHERE TRIM(email) <> '' GROUP BY LOWER(TRIM(email)) HAVING COUNT(*) > 1) duplicates").Scan(&conflicts).Error; err != nil {
		return err
	}
	if conflicts > 0 {
		return errors.New("duplicate normalized user emails, resolve before migration")
	}
	changed := "email <> LOWER(TRIM(email))"
	if common.UsingMainDatabase(common.DatabaseTypeMySQL) {
		changed = "CAST(email AS BINARY) <> CAST(LOWER(TRIM(email)) AS BINARY)"
	}
	if err := db.Exec("UPDATE users SET email=LOWER(TRIM(email)) WHERE email IS NOT NULL AND " + changed).Error; err != nil {
		return err
	}
	if common.UsingMainDatabase(common.DatabaseTypeMySQL) {
		// MySQL 5.7 lacks filtered and expression indexes. Generated keys preserve blank strings for old clients.
		for _, k := range []struct{ key, expr string }{
			{"email", "NULLIF(email,'')"}, {"username", "LOWER(username)"}, {"wechat_id", "NULLIF(wechat_id,'')"}, {"wechat_unionid", "NULLIF(wechat_unionid,'')"},
		} {
			name := "whale_" + k.key + "_key"
			if !db.Migrator().HasColumn(&User{}, name) {
				if err := db.Exec("ALTER TABLE users ADD COLUMN " + name + " VARCHAR(191) GENERATED ALWAYS AS (" + k.expr + ") VIRTUAL").Error; err != nil {
					return err
				}
			}
			if !db.Migrator().HasIndex(&User{}, "ux_"+name) {
				if err := db.Exec("CREATE UNIQUE INDEX ux_" + name + " ON users (" + name + ")").Error; err != nil {
					return err
				}
			}
		}
		var next int64
		if err := db.Raw("SELECT COALESCE(AUTO_INCREMENT,1) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='users'").Scan(&next).Error; err != nil {
			return err
		}
		if next < 100001 {
			return db.Exec("ALTER TABLE users AUTO_INCREMENT=100001").Error
		}
		return nil
	}
	return db.Transaction(func(tx *gorm.DB) error {
		for _, stmt := range []string{
			"CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_email ON users(email) WHERE email IS NOT NULL AND email <> ''",
			"CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_username ON users(LOWER(username))",
			"CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_wechat_id ON users(wechat_id) WHERE wechat_id IS NOT NULL AND wechat_id <> ''",
			"CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_wechat_unionid ON users(wechat_unionid) WHERE wechat_unionid IS NOT NULL AND wechat_unionid <> ''",
		} {
			if err := tx.Exec(stmt).Error; err != nil {
				return err
			}
		}
		if common.UsingMainDatabase(common.DatabaseTypePostgreSQL) {
			return tx.Exec(`DO $$
 DECLARE seq regclass := pg_get_serial_sequence('users','id'); high bigint; used boolean; floor_id bigint;
 BEGIN
 LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
 EXECUTE format('SELECT last_value, is_called FROM %s', seq) INTO high, used;
 SELECT GREATEST(COALESCE(MAX(id),0),100000) INTO floor_id FROM users;
 IF high < floor_id OR (high = floor_id AND NOT used) THEN PERFORM setval(seq, floor_id, true); END IF;
 END $$`).Error
		}
		if err := tx.Exec("INSERT INTO sqlite_sequence(name,seq) SELECT 'users',100000 WHERE NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='users')").Error; err != nil {
			return err
		}
		return tx.Exec("UPDATE sqlite_sequence SET seq=MAX(seq,100000) WHERE name='users' AND seq<100000").Error
	})
}

var allowedUsername = regexp.MustCompile(`^[A-Za-z0-9_-]{4,20}$`)
var ErrUsernameCooldown = errors.New("username cooldown")
var ErrUsernameUnavailable = errors.New("username unavailable")

func (u User) NextRename() *time.Time {
	if u.UsernameUpdatedAt == nil {
		return nil
	}
	next := u.UsernameUpdatedAt.Add(common.UsernameCooldown())
	return &next
}

func RenameUser(id int, name, display string) (*User, error) {
	var user User
	err := DB.Transaction(func(tx *gorm.DB) error {
		if err := lockForUpdate(tx).First(&user, id).Error; err != nil {
			return err
		}
		if name == user.Username && display == "" {
			return nil
		}
		changes := map[string]any{}
		if name != user.Username {
			normalized := strings.ToLower(name)
			switch normalized {
			case "admin", "system", "root", "support", "whale_admin":
				return ErrUsernameUnavailable
			}
			if !allowedUsername.MatchString(name) {
				return ErrUsernameUnavailable
			}
			var n int64
			if err := tx.Unscoped().Model(&User{}).Where("LOWER(username)=? AND id<>?", normalized, id).Count(&n).Error; err != nil {
				return err
			}
			if n > 0 {
				return ErrUsernameUnavailable
			}
			now := time.Now().UTC()
			if next := user.NextRename(); next != nil && now.Before(*next) {
				return ErrUsernameCooldown
			}
			changes["username"] = name
			changes["username_updated_at"] = now
			changes["username_change_count"] = gorm.Expr("username_change_count + 1")
			if display == "" && user.DisplayName == user.Username {
				display = name
			}
		}
		if display != "" {
			changes["display_name"] = display
		}
		if err := tx.Model(&user).Updates(changes).Error; err != nil {
			return err
		}
		return tx.First(&user, id).Error
	})
	if err != nil {
		return nil, err
	}
	return &user, updateUserCache(user)
}
