-- 사용자가 가져온 비공개 문제(#242). owner_id가 있으면 그 사용자만 보고 카탈로그에 올리지 않는다. 탈퇴하면 함께 지운다
ALTER TABLE problems ADD COLUMN owner_id TEXT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE problems ADD COLUMN source TEXT;
CREATE INDEX problems_owner ON problems(owner_id);
