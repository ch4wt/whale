-- PostgreSQL, run on the application database before starting the new gateway.
-- Existing authing_id and wechat_id store the Authing subject and WeChat OpenID.
-- Any identity collision aborts the transaction. Resolve ownership before retrying.
BEGIN;
LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS username_updated_at timestamptz,
    ADD COLUMN IF NOT EXISTS username_change_count bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS phone varchar(32),
    ADD COLUMN IF NOT EXISTS phone_verified_at timestamptz,
    ADD COLUMN IF NOT EXISTS auth_provider varchar(32) NOT NULL DEFAULT 'local_email',
    ADD COLUMN IF NOT EXISTS authing_id varchar(128),
    ADD COLUMN IF NOT EXISTS wechat_id text,
    ADD COLUMN IF NOT EXISTS wechat_unionid varchar(64);

UPDATE users SET email = lower(trim(email)) WHERE email <> lower(trim(email));
CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_email ON users(email) WHERE email IS NOT NULL AND email <> '';
CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_username ON users(lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_authing_id ON users(authing_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_whale_wechat_id ON users(wechat_id) WHERE wechat_id IS NOT NULL AND wechat_id <> '';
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
