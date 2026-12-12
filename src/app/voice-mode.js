// VoiceModeStore: the shared voice-mode flag. The browser owns the
// microphone/TTS and flips this flag via /api/voice-mode; the director
// extension reads the same file on every turn (before_agent_start) and
// appends spoken-style instructions when on. Persisted like the board;
// a missing/corrupt file is simply "off".
import fs from "node:fs";
import path from "node:path";

const LANGS = new Set(["fa", "en"]);

export class VoiceModeStore {
  constructor({ file }) {
    if (!file) throw new Error("VoiceModeStore requires a file");
    this.file = file;
    this.mode = { on: false, lang: "fa" };
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      this.mode = { on: !!data?.on, lang: LANGS.has(data?.lang) ? data.lang : "fa" };
    } catch {
      this.mode = { on: false, lang: "fa" };
    }
    return this.get();
  }

  get() {
    return { ...this.mode };
  }

  set(input) {
    if (!input || typeof input !== "object" || typeof input.on !== "boolean") {
      throw new Error("on must be a boolean");
    }
    let lang = this.mode.lang;
    if (input.lang !== undefined) {
      if (!LANGS.has(input.lang)) throw new Error("lang must be fa or en");
      lang = input.lang;
    }
    const next = { on: input.on, lang };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, this.file);
    this.mode = next;
    return this.get();
  }
}
