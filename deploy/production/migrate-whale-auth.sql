-- PostgreSQL, run on the application database before starting the new gateway.
-- Any identity collision aborts the transaction. Resolve ownership before retrying.
BEGIN;
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS username_updated_at timestamptz,
    ADD COLUMN IF NOT EXISTS username_change_count bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS phone varchar(32),
    ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz,
    ADD COLUMN IF NOT EXISTS auth_provider varchar(32) NOT NULL DEFAULT 'local_email',
    ADD COLUMN IF NOT EXISTS wechat_openid varchar(64),
    ADD COLUMN IF NOT EXISTS wechat_unionid varchar(64);

-- GORM does not remove constraints/defaults on columns absent from the new model.
-- Keep historical subjects for auditing, but new local accounts must leave them NULL.
-- Never copy an Authing subject or an OpenID from another application into the
-- direct website application's OpenID namespace.
DO $$
DECLARE
    legacy_column text;
BEGIN
    FOREACH legacy_column IN ARRAY ARRAY['authing_id', 'wechat_id'] LOOP
        IF EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = current_schema() AND table_name = 'users'
                     AND column_name = legacy_column) THEN
            EXECUTE format('ALTER TABLE users ALTER COLUMN %I DROP NOT NULL, ALTER COLUMN %I DROP DEFAULT', legacy_column, legacy_column);
            EXECUTE format('UPDATE users SET %I = NULL WHERE trim(%I) = %L', legacy_column, legacy_column, '');
        END IF;
    END LOOP;
END $$;

ALTER TABLE users
    ALTER COLUMN email DROP NOT NULL,
    ALTER COLUMN email DROP DEFAULT,
    ALTER COLUMN phone DROP NOT NULL,
    ALTER COLUMN phone DROP DEFAULT,
    ALTER COLUMN wechat_unionid DROP NOT NULL,
    ALTER COLUMN wechat_unionid DROP DEFAULT,
    ALTER COLUMN wechat_openid DROP NOT NULL,
    ALTER COLUMN wechat_openid DROP DEFAULT;
UPDATE users SET email = NULL WHERE trim(email) = '';
UPDATE users SET phone = NULL WHERE trim(phone) = '';
UPDATE users SET wechat_unionid = NULL WHERE trim(wechat_unionid) = '';
UPDATE users SET wechat_openid = NULL WHERE trim(wechat_openid) = '';
UPDATE users SET email = lower(trim(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_email ON users(email) WHERE email IS NOT NULL AND email <> '';
CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_username ON users(lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone);

CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_wechat_unionid ON users(wechat_unionid) WHERE wechat_unionid IS NOT NULL AND wechat_unionid <> '';

-- Never recycle IDs from deleted users or rolled-back inserts.
DO $$
DECLARE
    seq regclass := pg_get_serial_sequence('users','id');
    high bigint;
    used boolean;
    floor_id bigint;
BEGIN
    EXECUTE format('SELECT last_value, is_called FROM %s', seq) INTO high, used;
    SELECT greatest(coalesce(max(id), 0), 100000) INTO floor_id FROM users;
    IF high < floor_id OR (high = floor_id AND NOT used) THEN
        PERFORM setval(seq, floor_id, true);
    END IF;
END $$;
COMMIT;
