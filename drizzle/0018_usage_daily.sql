CREATE TABLE user_usage_daily(user_id text NOT NULL REFERENCES user_account(id) ON DELETE CASCADE,utc_day date NOT NULL,active_seconds int8multirange NOT NULL,PRIMARY KEY(user_id,utc_day));
