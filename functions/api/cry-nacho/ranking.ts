/**
 * Cloudflare Pages Function — ranking TOP 5 de Cry Nacho Cry.
 *
 *   GET  /api/cry-nacho/ranking  → { top: Entry[] }
 *   POST /api/cry-nacho/ranking  ← { name, score, hits, shots }
 *                                → { top: Entry[], rank, improved }
 *
 * Guarda en D1 (binding CRY_NACHO_DB, ver wrangler.toml) una fila por jugador
 * con su mejor partida y solo conserva las 5 mejores: quien sale del TOP 5 se
 * borra, así la tabla nunca crece.
 *
 * La puntuación la calcula el navegador, así que no es infalsificable: aquí
 * solo se rechaza lo que el juego no puede producir (ver validateRun). Para un
 * pique de oficina basta; no vale como antitrampas serio.
 *
 * Igual que _middleware.ts, este fichero lo compila el toolchain de Pages en
 * el despliegue; el `tsc -b` local no lo comprueba.
 */

interface D1Statement {
  bind: (...values: unknown[]) => D1Statement;
  all: <T>() => Promise<{ results: T[] }>;
}

interface D1Database {
  prepare: (query: string) => D1Statement;
  batch: (statements: D1Statement[]) => Promise<unknown[]>;
}

interface Env {
  CRY_NACHO_DB?: D1Database;
}

interface Context {
  request: Request;
  env: Env;
}

interface Entry {
  name: string;
  score: number;
  hits: number;
  shots: number;
}

interface Row extends Entry {
  name_key: string;
  updated_at: number;
}

const TOP_SIZE = 5;
const MAX_NAME_LENGTH = 12;

// Límites que salen de las reglas del juego (cry-nacho-cry-v1.6.html):
// 20 s de partida con un disparo cada 115 ms como mucho → 174 disparos; cada
// impacto suma entre 12 (10 + combo 1 × 2) y 90 (10 + combo 30 × 2 + 20 de
// llorera extrema). MAX_SHOTS deja algo de margen por el redondeo de frames.
const MAX_SHOTS = 180;
const MIN_POINTS_PER_HIT = 12;
const MAX_POINTS_PER_HIT = 90;

const TOP_QUERY = `SELECT name_key, name, score, hits, shots, updated_at
  FROM cry_nacho_scores
  ORDER BY score DESC, updated_at ASC LIMIT ${TOP_SIZE}`;

export const onRequestGet = async ({ env }: Context): Promise<Response> => {
  const db = env.CRY_NACHO_DB;
  if (!db) return json({ error: "Ranking no configurado." }, 503);
  return json({ top: (await readTop(db)).map(toEntry) });
};

export const onRequestPost = async ({ request, env }: Context): Promise<Response> => {
  const db = env.CRY_NACHO_DB;
  if (!db) return json({ error: "Ranking no configurado." }, 503);

  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > 1024) return json({ error: "Petición demasiado grande." }, 413);
    body = JSON.parse(raw);
  } catch {
    return json({ error: "JSON no válido." }, 400);
  }

  const run = validateRun(body);
  if (typeof run === "string") return json({ error: run }, 400);

  const nameKey = run.name.toLocaleLowerCase("es");
  const now = Date.now();

  // En un único batch (transacción en D1): guarda la partida solo si mejora
  // la marca de ese jugador y recorta la tabla al TOP 5.
  await db.batch([
    db
      .prepare(
        `INSERT INTO cry_nacho_scores (name_key, name, score, hits, shots, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (name_key) DO UPDATE SET
           name = excluded.name,
           score = excluded.score,
           hits = excluded.hits,
           shots = excluded.shots,
           updated_at = excluded.updated_at
         WHERE excluded.score > cry_nacho_scores.score`,
      )
      .bind(nameKey, run.name, run.score, run.hits, run.shots, now),
    db.prepare(
      `DELETE FROM cry_nacho_scores WHERE name_key NOT IN (
         SELECT name_key FROM cry_nacho_scores
         ORDER BY score DESC, updated_at ASC LIMIT ${TOP_SIZE}
       )`,
    ),
  ]);

  const rows = await readTop(db);
  const index = rows.findIndex((row) => row.name_key === nameKey);

  return json({
    top: rows.map(toEntry),
    // Puesto del jugador en el TOP 5 (1-5) o null si se ha quedado fuera.
    rank: index === -1 ? null : index + 1,
    // true si su fila se ha escrito con esta partida; false si ya tenía una
    // marca igual o mejor (o no ha entrado).
    improved: index !== -1 && rows[index].updated_at === now,
  });
};

async function readTop(db: D1Database): Promise<Row[]> {
  const { results } = await db.prepare(TOP_QUERY).all<Row>();
  return results;
}

/** Lo que ve el navegador: sin la clave interna ni la fecha. */
function toEntry({ name, score, hits, shots }: Row): Entry {
  return { name, score, hits, shots };
}

/** Devuelve la partida saneada o un mensaje de error para el jugador. */
function validateRun(body: unknown): Entry | string {
  if (typeof body !== "object" || body === null) return "Petición no válida.";
  const { name, score, hits, shots } = body as Record<string, unknown>;

  if (typeof name !== "string") return "Falta el nombre.";
  // Espacios seguidos (y saltos de línea), a uno; fuera el resto de
  // caracteres de control y los que voltean o esconden texto.
  const cleanName = name
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\u200B\u202A-\u202E\u2066-\u2069\uFEFF]/gu, "")
    .trim();
  const length = Array.from(cleanName).length;
  if (length === 0) return "Escribe un nombre.";
  if (length > MAX_NAME_LENGTH) return `El nombre admite ${MAX_NAME_LENGTH} caracteres como mucho.`;

  if (!isCount(score) || !isCount(hits) || !isCount(shots)) return "Partida no válida.";
  if (score === 0) return "Con 0 puntos no se entra en el ranking.";

  const plausible =
    shots <= MAX_SHOTS &&
    hits >= 1 &&
    hits <= shots &&
    score >= hits * MIN_POINTS_PER_HIT &&
    score <= hits * MAX_POINTS_PER_HIT;
  if (!plausible) return "Esa puntuación no cuadra con las reglas del juego.";

  return { name: cleanName, score, hits, shots };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // El ranking cambia con cada partida: nada de caché en el edge ni en el navegador.
      "cache-control": "no-store",
    },
  });
}
