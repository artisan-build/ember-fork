-- What single sign-on says of someone besides who they are (src/sso-profile.ts), kept by the Workspace
-- (scope "workspace" in src/migrations.ts) on their user. sso_pro is 1 while the provider lists them in
-- the group SSO_PRO_GROUP names, whom the Pro badge marks, and 0 otherwise. avatar_source says where
-- their avatar came from: 'sso' for the provider's picture claim, whose address sso_picture keeps,
-- 'own' once they upload or remove one themselves, which the provider's picture never replaces, and
-- NULL before either, as for everyone who was here already.
ALTER TABLE users ADD COLUMN sso_pro INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN avatar_source TEXT;
ALTER TABLE users ADD COLUMN sso_picture TEXT;
