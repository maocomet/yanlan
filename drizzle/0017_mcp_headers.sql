CREATE TABLE mcp_headers_v03(server_id text PRIMARY KEY REFERENCES mcp_server(id) ON DELETE CASCADE,ciphertext text NOT NULL,names jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now());
