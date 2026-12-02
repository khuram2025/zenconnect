-- A role created by a migration (like zen_kamailio in the real stack) and a table it can read.
CREATE ROLE zc_reader NOLOGIN;
CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL);
GRANT SELECT ON notes TO zc_reader;
