// Descarga las portadas de los discos a covers/ y arma previews.js con los links de los previews de 30 s de iTunes.
// Así la página no le hace ningún pedido a la API de iTunes.
//
// Uso (Node 18 o más nuevo), desde esta carpeta:
//   node descargar-portadas.mjs           -> baja solo lo que falta
//   node descargar-portadas.mjs --force   -> vuelve a bajar todo
//   node descargar-portadas.mjs otro.html -> si tenés más de un .html en la carpeta
//
// Lee la lista de discos y canciones del propio HTML: si la cambiás, volvé a correrlo.
// Si un disco no aparece en iTunes, podés guardar la imagen a mano como covers/<nombre-del-disco>.jpg
// (el script te dice el nombre exacto).

import { readFile, writeFile, mkdir, access, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIR = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const FORCE = args.includes("--force");
const COVERS_DIR = join(DIR, "covers");
const PREVIEWS_FILE = join(DIR, "previews.js");
const API = process.env.ITUNES_API || "https://itunes.apple.com";
const GAP = Number(process.env.ITUNES_GAP ?? 3500);          // ~17 pedidos por minuto (iTunes permite ~20)
const COOLDOWN = Number(process.env.ITUNES_COOLDOWN ?? 60000); // espera si iTunes igual corta
const COUNTRIES = ["US", "GB"];
const COVER_SIZE = 600;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const exists = p => access(p).then(() => true, () => false);
// Mismas funciones que usa el HTML
const slug = s => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const norm = s => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s*[\(\[][^\)\]]*[\)\]]/g, "").replace(/\s+-\s+.*$/, "").replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
const ARTIST = norm("The Strokes");

let last = 0, calls = 0;
async function itunes(path, params) {
  for (let attempt = 1; ; attempt++) {
    const wait = last + GAP - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now(); calls++;
    const res = await fetch(`${API}/${path}?` + new URLSearchParams(params));
    if (res.ok) return res.json();
    if ((res.status === 403 || res.status === 429) && attempt < 4) {
      console.log(`   iTunes limitó los pedidos (HTTP ${res.status}); espero ${COOLDOWN / 1000} s y sigo...`);
      await sleep(COOLDOWN);
      continue;
    }
    throw new Error(`iTunes respondió HTTP ${res.status} (${path})`);
  }
}

// Busca un disco por nombre. strict = exigir que el artista sea exactamente The Strokes.
function pick(list, album, strict) {
  const na = norm(album);
  const mine = list.filter(c => c.collectionId && c.artworkUrl100 && (strict ? norm(c.artistName) === ARTIST : norm(c.artistName).includes("strokes")));
  return mine.find(c => norm(c.collectionName) === na) || mine.find(c => norm(c.collectionName).startsWith(na));
}

async function main() {
  if (typeof fetch !== "function") throw new Error("Necesitás Node 18 o más nuevo (node --version).");

  // El HTML de la tierlist: el que pases como argumento, o el .html de esta carpeta que tenga "const albums"
  const re = /const albums\s*=\s*(\[[\s\S]*?\n\]);/;
  const given = args.find(a => !a.startsWith("--"));
  const candidates = given ? [given] : (await readdir(DIR)).filter(f => f.toLowerCase().endsWith(".html"));
  let m = null;
  for (const f of candidates) { m = (await readFile(join(DIR, f), "utf8").catch(() => "")).match(re); if (m) break; }
  if (!m) throw new Error("No encontré el HTML de la tierlist (con \"const albums = [...]\") en esta carpeta.");
  const albums = JSON.parse(m[1]);
  const totalSongs = albums.reduce((n, [, s]) => n + s.length, 0);

  let previews = {};
  if (!FORCE && await exists(PREVIEWS_FILE)) {
    const t = await readFile(PREVIEWS_FILE, "utf8");
    try { previews = JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1)); } catch {}
  }
  await mkdir(COVERS_DIR, { recursive: true });

  const todo = [];
  for (const [album, songs] of albums) {
    const coverPath = join(COVERS_DIR, slug(album) + ".jpg");
    const needCover = FORCE || !(await exists(coverPath));
    const needSongs = songs.filter(s => !previews[`${album}::${s}`]);
    if (needCover || needSongs.length) todo.push({ album, coverPath, needCover, needSongs });
  }
  if (!todo.length) {
    console.log("Ya está todo descargado. (Usá --force para volver a bajar.)");
    return;
  }

  try {
    // 1) Todos los discos de la banda, con pocos pedidos
    console.log("Buscando el catálogo de The Strokes en iTunes...");
    const catalog = [];
    const found = await itunes("search", { term: "The Strokes", media: "music", entity: "musicArtist", limit: 10, country: "US" });
    const artist = (found.results || []).find(a => norm(a.artistName) === ARTIST);
    if (artist) {
      for (const country of COUNTRIES) {
        const r = await itunes("lookup", { id: artist.artistId, entity: "album", limit: 200, country });
        for (const c of r.results || []) if (c.wrapperType === "collection") catalog.push({ ...c, country });
        if (todo.every(t => pick(catalog, t.album, false))) break;
      }
    }

    // 2) Portada y temas de cada disco
    const notFound = [];
    for (const t of todo) {
      console.log(`\n${t.album}`);
      let c = pick(catalog, t.album, false);
      for (const country of COUNTRIES) {
        if (c) break;
        const r = await itunes("search", { term: `The Strokes ${t.album}`, media: "music", entity: "album", limit: 25, country });
        c = pick((r.results || []).map(x => ({ ...x, country })), t.album, true);
      }
      if (!c) { console.log("   No está en iTunes."); notFound.push(t.album); continue; }

      if (t.needCover) {
        const url = c.artworkUrl100.replace(/\d+x\d+bb/, `${COVER_SIZE}x${COVER_SIZE}bb`);
        const img = await fetch(url);
        if (img.ok) {
          await writeFile(t.coverPath, Buffer.from(await img.arrayBuffer()));
          console.log(`   ok  portada -> covers/${slug(t.album)}.jpg`);
        } else console.log(`   FALTA portada (HTTP ${img.status} al bajarla)`);
      }
      if (t.needSongs.length) {
        const lk = await itunes("lookup", { id: c.collectionId, entity: "song", limit: 200, country: c.country });
        const tracks = {};
        for (const x of lk.results || []) if (x.wrapperType === "track" && x.previewUrl) tracks[norm(x.trackName)] ??= x.previewUrl;
        let n = 0;
        for (const s of t.needSongs) {
          const ns = norm(s);
          const k = tracks[ns] ? ns : Object.keys(tracks).find(k => k.length > 2 && (k.startsWith(ns) || ns.startsWith(k)));
          if (k) { previews[`${t.album}::${s}`] = tracks[k]; n++; }
        }
        console.log(`   ok  ${n}/${t.needSongs.length} previews`);
      }
    }

    // 3) Temas que no están en esa edición del disco (ej. "New York City Cops" en la edición de EE.UU.): búsqueda suelta
    const loose = todo.flatMap(t => t.needSongs.filter(s => !previews[`${t.album}::${s}`]).map(s => [t.album, s]));
    if (loose.length) console.log(`\nBuscando ${loose.length} tema(s) suelto(s)...`);
    for (const [album, song] of loose) {
      const ns = norm(song), na = norm(album);
      const score = t => { const tn = norm(t.trackName); return (tn === ns ? 4 : tn.startsWith(ns) ? 2 : 0) + (norm(t.collectionName).startsWith(na) ? 1 : 0); };
      let best = null;
      for (const country of COUNTRIES) {
        const r = await itunes("search", { term: `The Strokes ${song}`, media: "music", entity: "song", limit: 50, country });
        best = (r.results || []).filter(t => t.previewUrl && norm(t.artistName) === ARTIST && score(t) >= 2).sort((a, b) => score(b) - score(a))[0];
        if (best) break;
      }
      if (best) { previews[`${album}::${song}`] = best.previewUrl; console.log(`   ok  ${song}`); }
      else console.log(`   FALTA ${song}`);
    }

    if (notFound.length && catalog.length) {
      const names = [...new Set(catalog.map(c => c.collectionName))];
      console.log(`\nDiscos de The Strokes que sí aparecen en iTunes (${names.length}):\n   ` + names.join(" | "));
    }
  } finally {
    // Se guarda lo que se haya conseguido, aunque algo haya fallado a mitad de camino
    const ordered = {};
    for (const [a, songs] of albums) for (const s of songs) { const id = `${a}::${s}`; if (previews[id]) ordered[id] = previews[id]; }
    const json = JSON.stringify(ordered, null, 1).replace(/[\u007f-￿]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
    await writeFile(PREVIEWS_FILE, `// Generado por descargar-portadas.mjs: links a los previews de 30 s de iTunes, por canción.\nwindow.STROKES_PREVIEWS = ${json};\n`);

    const missingCovers = [];
    for (const [a] of albums) if (!(await exists(join(COVERS_DIR, slug(a) + ".jpg")))) missingCovers.push(a);
    console.log(`\nListo: ${albums.length - missingCovers.length}/${albums.length} portadas, ${Object.keys(ordered).length}/${totalSongs} previews (${calls} pedidos a iTunes).`);
    for (const a of missingCovers) console.log(`   Sin portada: ${a} -> podés guardarla a mano como covers/${slug(a)}.jpg`);
    const missingSongs = albums.flatMap(([a, s]) => s.filter(x => !ordered[`${a}::${x}`]));
    if (missingSongs.length) console.log(`   Sin preview (${missingSongs.length}): ${missingSongs.join(", ")}`);
  }
}

main().catch(e => {
  console.error(`\nError: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ""}`);
  process.exitCode = 1;
});
