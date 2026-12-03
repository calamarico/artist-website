-- Ranking de Cry Nacho Cry: una fila por jugador con su mejor partida.
-- name_key es el nombre normalizado (minúsculas) para que "Marta" y "MARTA"
-- sean la misma persona; name conserva cómo lo escribió.
CREATE TABLE IF NOT EXISTS cry_nacho_scores (
  name_key   TEXT PRIMARY KEY,
  name       TEXT    NOT NULL,
  score      INTEGER NOT NULL,
  hits       INTEGER NOT NULL,
  shots      INTEGER NOT NULL,
  updated_at INTEGER NOT NULL -- epoch ms; a igual puntuación gana el más antiguo
);

CREATE INDEX IF NOT EXISTS cry_nacho_scores_rank
  ON cry_nacho_scores (score DESC, updated_at ASC);
