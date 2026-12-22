-- Which Space Child person opens which research account. Only adds; safe to run twice.
-- merged_into NULL = the person's current id. Not NULL = an older id of the same person, kept so it still works.
CREATE TABLE IF NOT EXISTS space_child_links (
  sc_user_id varchar PRIMARY KEY,
  user_id varchar NOT NULL CONSTRAINT space_child_links_user_id_users_id_fk REFERENCES users(id) ON DELETE CASCADE,
  merged_into varchar,
  previous_user_id varchar,
  linked_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS space_child_links_one_person ON space_child_links (user_id) WHERE merged_into IS NULL;
CREATE INDEX IF NOT EXISTS space_child_links_user ON space_child_links (user_id);
