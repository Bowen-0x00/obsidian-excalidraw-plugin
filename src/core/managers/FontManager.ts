import type { Packages } from "src/types/types";
import type {
  ExcalidrawElement,
  ExcalidrawTextElement,
} from "@zsviczian/excalidraw/types/element/src/types"; //ymjr
import { Notice, normalizePath, Platform, requestUrl, type TAbstractFile, TFile } from "obsidian"; //ymjr
import {
  CJK_STYLE_ID,
  DEVICE,
  FONTS_STYLE_ID, //ymjr
  VIEW_TYPE_EXCALIDRAW, //ymjr
} from "src/constants/constants";
import { t } from "src/lang/helpers";
import { getXiaolaiSubsets, matchesCJKRange, preloadXiaolaiSubsets } from "src/utils/CJKLoader";
import { getFontDataURL, getVaultFontDataURL } from "src/utils/embeddedAssetUtils"; //ymjr
import {
  getFontFamilyFromBuffer, //ymjr
  getFontMetrics,
  type FontMetrics, //ymjr
} from "src/utils/fontMetrics";
import { isVaultFontFile, isXiaolaiSubset } from "src/utils/fontUtils";
import { FONT_URLS } from "src/constants/safeUrls";
import { fontFingerprint, isSvgEmbeddingRestricted } from "src/utils/fontMetadata";
import { getDataURL, errorlog } from "src/utils/coreUtils";
import { readLocalFileBinary } from "src/utils/fileUtils"; //ymjr
import { GoogleVaultFonts } from "./GoogleVaultFonts";
import { FALLBACK_FONT_METRICS, VAULT_FONT_PROVIDER, VaultFontRegistry } from "./VaultFontRegistry";
import { SYSTEM_FONT_PROVIDER, SystemFonts, systemFontName } from "./SystemFonts";
import type { DrawingFontFamily, FontAsset, FontNetworkPolicy, RegisteredVaultFont, VaultFontChange, VaultFontChangeFailure } from "src/types/fontRegistry";
import { isVaultFontPath } from "src/core/settings/userFontSettings";
import type { FontDefinition } from "@zsviczian/excalidraw/types/excalidraw/fonts/Fonts";
import type { FontProvider, FontProviders } from "@zsviczian/excalidraw/types/excalidraw/types";
import type ExcalidrawPlugin from "src/core/main";

declare const mainDocument: Document;

type RuntimePackageProvider = () => Packages;

interface RuntimeFontFaceDefinition {
  family: string;
  source: string | ArrayBuffer;
  descriptors?: FontFaceDescriptors;
}

//ymjr
interface DesktopElectronFS {
  existsSync: (path: string) => boolean;
  readFileSync: (path: string) => Uint8Array;
  openSync: (path: string, flags: string) => number;
  readSync: (fd: number, buffer: Uint8Array, offset: number, length: number, position: number) => number;
  closeSync: (fd: number) => void;
  readdirSync: (path: string) => string[];
}

interface DesktopElectronPath {
  join: (...args: string[]) => string;
}

interface DesktopElectronRuntime {
  require?: (module: string) => DesktopElectronFS & DesktopElectronPath;
  process?: { env?: Record<string, string> };
}

const getDesktopRuntime = (): DesktopElectronRuntime | null => {
  if (!DEVICE.isDesktop && !Platform.isDesktop) {
    return null;
  }
  const electronWin = window as unknown as DesktopElectronRuntime;
  return typeof electronWin.require === "function" ? electronWin : null;
};

//ymjr
export interface RegisteredFontData {
  family: string;
  fileName: string;
  dataURL: string;
  arrayBuffer: ArrayBuffer | null;
  extension: string;
  fontMetrics?: FontMetrics;
  source: "cjk" | "folder" | "vault-file" | "system" | "url" | "buffer" | "dynamic";
}

export interface SystemFontInfo {
  family: string;
  fileName: string;
  path: string;
  isLoaded: boolean;
}

export interface UnregisteredFontResult {
  family: string;
  count: number;
  elementIds: string[];
}

export interface FontRegistrationOptions {
  /** Optional custom font family name. If omitted, will be auto-detected from buffer or filename. */
  name?: string;
  fontFamily?: string;
  /** Vault file or vault path string (e.g. "fonts/MyFont.ttf") */
  file?: string | TFile;
  /** Binary data buffer (ArrayBuffer or Uint8Array) */
  data?: ArrayBuffer | Uint8Array;
  /** Remote URL to download font from (http:// or https://) */
  url?: string;
  /** Local filesystem path (desktop only, e.g. "C:/Windows/Fonts/simhei.ttf") */
  path?: string;
  /** File name or extension hint (e.g. "myfont.ttf", "woff2", etc.) */
  fileName?: string;
  extension?: string;
  /**
   * If true or folder path string, saves downloaded or external font into the vault.
   * Default: false. If true, saves into multiFontsFolder (or "Excalidraw/Fonts").
   */
  saveToVault?: boolean | string;
  /** MIME type if known */
  mimeType?: string;
  /** Descriptors for FontFace (e.g. weight, style) */
  descriptors?: FontFaceDescriptors;
}

const SYSTEM_FONT_MAP: Record<string, string> = {
  simhei: "simhei.ttf",
  "黑体": "simhei.ttf",
  simsun: "simsun.ttc",
  "宋体": "simsun.ttc",
  kaiti: "simkai.ttf",
  "楷体": "simkai.ttf",
  fangsong: "simfang.ttf",
  "仿宋": "simfang.ttf",
  msyh: "msyh.ttc",
  "microsoft yahei": "msyh.ttc",
  "微软雅黑": "msyh.ttc",
  dengxian: "Deng.ttf",
  "等线": "Deng.ttf",
  consolas: "consola.ttf",
  arial: "arial.ttf",
  calibri: "calibri.ttf",
  "times new roman": "times.ttf",
  "courier new": "cour.ttf",
  tahoma: "tahoma.ttf",
  verdana: "verdana.ttf",
  "segoe ui": "segoeui.ttf",
  pingfang: "PingFang.ttc",
  "pingfang sc": "PingFang.ttc",
  "苹方": "PingFang.ttc",
  songti: "Songti.ttc",
  "songti sc": "Songti.ttc",
  "kaiti sc": "Kaiti.ttc",
  menlo: "Menlo.ttc",
  monaco: "Monaco.ttf",
  helvetica: "Helvetica.ttc",
};
/**
 * Owns CJK and custom-font discovery, document registration, and
 * readiness state while preserving the plugin's existing public font facade.
 */
export class FontManager {
  // Intentionally true to preserve the existing startup race behavior.
  private fontsReady = true;
  private readonly registeredFontFaces = new WeakMap<
    Document,
    Map<string, FontFace[]>
  >(); //ymjr
  private readonly customFonts = new Map<string, RegisteredFontData>(); //ymjr
  private cachedSystemFonts: SystemFontInfo[] | null = null; //ymjr
  private unregisterFontResolvers?: () => void;
  private unregisterLocalFontMigration?: () => void;
  private readonly fontAvailabilityListeners = new Set<() => void>();
  public readonly registry: VaultFontRegistry;
  public readonly google: GoogleVaultFonts;
  public readonly system: SystemFonts;
  private migration?: Promise<void>;
  private cjkWrite?: Promise<void>;
  private readonly pendingCjk = new Map<string, Promise<ArrayBuffer | undefined>>();
  private readonly missingCjk = new Map<string, number>();

  public constructor(
    private readonly plugin: ExcalidrawPlugin,
    private readonly getRuntimePackage: RuntimePackageProvider,
  ) {
    const decode = async (data: ArrayBuffer) => {
      const codec = await this.getRuntimePackage().excalidrawLib.loadWoff2Codec();
      return codec.decompress(data).buffer;
    };
    this.registry = new VaultFontRegistry(plugin, decode);
    this.google = new GoogleVaultFonts(plugin, this.registry, decode,
      () => new (this.getRuntimePackage().excalidrawLib.FontUnavailableError)(),
      () => this.notifyFontAvailability(),
      (family) => this.refreshGoogleFontRegistration(family),
    );
    this.system = new SystemFonts(plugin.app,
      () => this.getOpenObsidianDocuments().find(doc => !doc.hidden)?.defaultView,
      decode, () => new (this.getRuntimePackage().excalidrawLib.FontUnavailableError)(),
      (names) => {
        if (names?.length && this.unregisterFontResolvers) {
          const documents = this.getOpenObsidianDocuments();
          const {Fonts} = this.getRuntimePackage().excalidrawLib;
          for (const name of names) {
            for (const face of Fonts.invalidateCustomFont(`${SYSTEM_FONT_PROVIDER}:${name}`)) {
              documents.forEach(doc => doc.fonts.delete(face));
            }
          }
        }
        this.notifyFontAvailability();
      });
    const vault = plugin.app.vault;
    const notifyFontChanged = (file: TAbstractFile, oldPath?: string) => {
      if (file instanceof TFile) {
        if (isVaultFontFile(file) || (oldPath && this.isTrackedFontPath(oldPath))) {
          if (this.registry.fileChanged(file.path, oldPath)) this.persistFontSettings();
          for (const family of this.google.reconcileSyncedFile(file.path)) {
            this.refreshGoogleFontRegistration(family);
          }
          if (this.isTrackedFontPath(file.path)) this.migrateConfiguredFonts();
          if (file.path.startsWith(this.registry.localFolder + "/")) this.reconcileManagedLocalFonts(file.path);
          this.notifyFontAvailability();
        }
      } else if (this.isTrackedFontPath(oldPath ?? file.path)) {
        if (this.registry.fileChanged(file.path, oldPath)) this.persistFontSettings();
        this.notifyFontAvailability();
      }
    };
    plugin.registerEvent(vault.on("create", notifyFontChanged));
    plugin.registerEvent(vault.on("delete", notifyFontChanged));
    plugin.registerEvent(vault.on("rename", notifyFontChanged));
    plugin.registerEvent(vault.on("modify", notifyFontChanged));
  }

  /** Whether font initialization permits the plugin readiness wait to finish. */
  public get isReady(): boolean {
    return this.fontsReady;
  }

  private getVaultFont(path: string): TFile | null {
    return this.registry.getFile(path);
  }

  private refreshGoogleFontRegistration(family: string): void {
    if (!this.unregisterFontResolvers) return;
    const documents = this.getOpenObsidianDocuments();
    const { Fonts } = this.getRuntimePackage().excalidrawLib;
    for (const face of Fonts.invalidateCustomFont(`google:${family}`)) {
      documents.forEach((document) => document.fonts.delete(face));
    }
  }

  private isTrackedFontPath(path: string): boolean {
    return [...(this.plugin.settings?.additionalFonts ?? []), this.plugin.settings?.legacyVaultFontPath,
      ...(this.plugin.settings?.userFonts?.registry ?? []).flatMap((font) => font.assets.map((asset) => asset.path))]
      .some((fontPath) => fontPath === path || fontPath?.startsWith(`${path}/`));
  }

  private persistFontSettings(): void {
    void this.registry.persist().catch((error: unknown) => errorlog({ where: "persistFontSettings", error }));
  }

  private migrateConfiguredFonts(): void {
    if (!this.unregisterFontResolvers || this.migration !== undefined) return;
    this.migration = this.registry.migrateSlots().then(() => {
      if (!this.unregisterFontResolvers) return;
      this.updateLocalFontMigration();
      this.notifyFontAvailability();
    }).catch((error: unknown) => errorlog({ where: "migrateConfiguredFonts", error }))
      .finally(() => { this.migration = undefined; });
  }

  public reconcileManagedLocalFonts(changedPath?: string): void {
    if (!this.unregisterFontResolvers) return;
    void this.registry.reconcileManagedLocalPaths(changedPath).then((updated) => {
      if (updated && this.unregisterFontResolvers) this.notifyFontAvailability();
    }).catch((error: unknown) => errorlog({ where: "reconcileManagedLocalFonts", error }));
  }

  public subscribeToFontAvailability(listener: () => void): () => void {
    this.fontAvailabilityListeners.add(listener);
    return () => this.fontAvailabilityListeners.delete(listener);
  }

  public notifyFontAvailability(): void {
    this.fontAvailabilityListeners.forEach((listener) => listener());
  }

  public updateLocalFontMigration(): void {
    const { registerObsidianLocalFontMigration } = this.getRuntimePackage().excalidrawLib;
    const path = this.plugin.settings.legacyVaultFontPath;
    this.unregisterLocalFontMigration?.();
    this.unregisterLocalFontMigration = registerObsidianLocalFontMigration(
      this.registry.settings.legacyIdentity ?? (path ? `${VAULT_FONT_PROVIDER}:${path}` : 1),
    );
  }

  private readonly resolveVaultFont: FontProvider["resolve"] = async (path) => {
    // Older drawings can name a valid path that was never kept in settings.
    // Preserve its alias on first use without adding it to the picker.
    const { FontUnavailableError } = this.getRuntimePackage().excalidrawLib;
    const file = this.getVaultFont(path);
    const entry = this.registry.findLocal(path) ??
      (file ? await this.registry.register(path, false).catch((): undefined => undefined) : undefined);
    if (entry) {
      const fontFaces: FontDefinition["fontFaces"][number][] = [];
      for (const asset of entry.assets) {
        const bytes = await this.registry.readAsset(asset);
        if (bytes) fontFaces.push({ uri: await getDataURL(bytes, "font/" + entry.metadata.format),
          descriptors: { unicodeRange: asset.unicodeRange, weight: "400", style: "normal" } });
      }
      const [first, ...rest] = fontFaces;
      if (!first || !this.unregisterFontResolvers) throw new FontUnavailableError();
      return { label: entry.label, metadata: { metrics: entry.metadata.metrics ?? FALLBACK_FONT_METRICS }, fontFaces: [first, ...rest] };
    }
    if (!file) {
      throw new FontUnavailableError();
    }
    const { dataURL, arrayBuffer } = await getVaultFontDataURL(this.plugin.app, file).catch((error: unknown) => {
      if (this.getVaultFont(path) !== file) {
        throw new FontUnavailableError();
      }
      throw error;
    });
    if (!this.unregisterFontResolvers || this.getVaultFont(path) !== file) {
      throw new FontUnavailableError();
    }
    const metrics = arrayBuffer && !file.extension.toLowerCase().startsWith("woff")
      ? getFontMetrics(arrayBuffer)
      : undefined;
    return {
      label: file.basename,
      metadata: { metrics: metrics || FALLBACK_FONT_METRICS },
      fontFaces: [{ uri: dataURL }],
    };
  };

  private getVaultPickerFonts() {
    const complete = this.registry.settings.setupComplete;
    const legacy = [...new Set(this.plugin.settings.additionalFonts)]
      .filter(Boolean)
      .flatMap((path) => {
        const file = this.getVaultFont(path);
        const registered = this.registry.findLocal(path);
        if ((complete && registered) || (!file && !registered)) return [];
        const id = registered?.id.startsWith(VAULT_FONT_PROVIDER + ":")
          ? registered.id.slice(VAULT_FONT_PROVIDER.length + 1) : path;
        return [{id, label: registered?.label ?? file.basename}];
      });
    if (!complete) return legacy;
    const offered = this.registry.availableEntries.filter(({source}) => source === "local")
      .map((entry) => ({
        id: entry.id.slice(VAULT_FONT_PROVIDER.length + 1),
        label: entry.assets.some((asset) => this.registry.getFile(asset.path))
          ? entry.label : entry.label + " · " + t("FONT_FILE_MISSING"),
      }));
    return [...offered, ...legacy];
  }

  public getFontProviders(): FontProviders {
    const systemBadge = this.getRuntimePackage().react.createElement("span", {
      className: "excalidraw-custom-font-badge excalidraw-system-font-badge",
    }, t("FONT_SYSTEM_LABEL"));
    return {
      [VAULT_FONT_PROVIDER]: { availableFonts: this.getVaultPickerFonts(), resolve: this.resolveVaultFont,
        canPreloadPreview: (key) => this.registry.findLocal(key)?.assets.some((asset) => this.registry.getFile(asset.path)) ?? !!this.getVaultFont(key) },
      google: this.google.provider(),
      [SYSTEM_FONT_PROVIDER]: this.system.provider(systemBadge),
    };
  }

  public canInlineFont(family: DrawingFontFamily): boolean {
    if (typeof family !== "string") return family !== 4;
    if (this.customFonts.has(family)) return true; //ymjr
    const system = systemFontName(family);
    if (system !== undefined) return this.system.canEmbed(system);
    const entry = family.startsWith(VAULT_FONT_PROVIDER + ":")
      ? this.registry.findLocal(family.slice(VAULT_FONT_PROVIDER.length + 1))
      : this.registry.find(family);
    return !isSvgEmbeddingRestricted(entry?.metadata.embeddingFlags) &&
      (family.startsWith("google:") || entry !== undefined) && entry?.externalEmbedding !== false;
  }

  async setNetworkPolicy(policy: FontNetworkPolicy): Promise<void> {
    this.registry.settings.network = policy;
    this.google.cancel();
    this.missingCjk.clear();
    await this.registry.persist();
    this.notifyFontAvailability();
  }

  async finishFontSetup(): Promise<void> {
    this.registry.settings.setupComplete = true;
    await this.registry.persist();
    this.notifyFontAvailability();
  }

  getPickerFavorites(): DrawingFontFamily[] {
    const local = this.registry.settings.setupComplete ? undefined
      : new Set(this.getVaultPickerFonts().map(({id}) => VAULT_FONT_PROVIDER + ":" + id));
    const google = new Set(this.google.pickerFamilies().map((name) => "google:" + name));
    return this.registry.settings.favorites.filter((family) => typeof family === "number" ||
      (family.startsWith("google:") ? google.has(family) : !local || local.has(family)));
  }

  setPickerFavorites(favorites: DrawingFontFamily[]): Promise<void> {
    const visible = new Set(this.getPickerFavorites());
    return this.setFavorites([...favorites, ...this.registry.settings.favorites.filter((family) => !visible.has(family))]);
  }

  async setFavorites(favorites: DrawingFontFamily[]): Promise<void> {
    this.registry.settings.favorites = [...new Set(favorites)];
    await this.registry.persist();
    this.notifyFontAvailability();
  }

  async setOffered(entry: RegisteredVaultFont, offered: boolean): Promise<void> {
    const remaining = this.registry.settings.offered.filter((id) => id !== entry.id);
    this.registry.settings.offered = offered ? [...remaining, entry.id] : remaining;
    await this.registry.persist();
    this.notifyFontAvailability();
  }

  /** Apply vault font choices while preserving registered identities. */
  async applyVaultFontChanges(changes: ReadonlyMap<string, VaultFontChange>,
    progress?: (path: string) => void): Promise<VaultFontChangeFailure[]> {
    const failed: VaultFontChangeFailure[] = [];
    const {vault} = this.plugin.app;
    for (const [key, {id, path: requestedPath, shown, move, externalEmbedding}] of changes) {
      let entry = id ? this.registry.find(id) : undefined;
      const asset = entry?.assets[0];
      const path = asset?.path ?? requestedPath;
      progress?.(path);
      const needsRegistration = !entry && (shown || externalEmbedding !== undefined);
      const needsFile = move || needsRegistration;
      const file = needsFile && isVaultFontPath(path) ? vault.getFileByPath(path) : null;
      if ((id && !entry) || (needsFile && (!file || !isVaultFontFile(file)))) {
        failed.push({key, path, reason: "FONT_FILE_MISSING"});
        continue;
      }
      if (needsRegistration) {
        try {
          entry = await this.registry.register(path, false, false);
        } catch {
          failed.push({key, path, reason: "FONT_VAULT_REGISTER_FAILED"});
          continue;
        }
      }
      if (externalEmbedding === true && isSvgEmbeddingRestricted(entry?.metadata.embeddingFlags)) {
        failed.push({key, path, reason: "FONT_SVG_EMBED_RESTRICTED"});
        continue;
      }
      if (move && file) {
        const reason = await this.moveLocalFontFile(file, path, asset);
        if (reason) {
          failed.push({key, path, reason});
          continue;
        }
      }
      if (entry && shown !== undefined) this.setFontOffered(entry.id, shown);
      if (entry && externalEmbedding !== undefined) entry.externalEmbedding = externalEmbedding;
    }
    await this.registry.persist();
    this.notifyFontAvailability();
    return failed;
  }

  private setFontOffered(id: RegisteredVaultFont["id"], offered: boolean): void {
    if (offered && !this.registry.settings.offered.includes(id)) this.registry.settings.offered.push(id);
    if (!offered) this.registry.settings.offered = this.registry.settings.offered.filter((font) => font !== id);
  }

  /** Apply a selection with one settings save after processing the font files. */
  async applyGoogleFontChanges(changes: ReadonlyMap<string, {stored?: boolean; offered?: boolean}>,
    progress?: (name: string) => void): Promise<string[]> {
    const failed: string[] = [];
    for (const [name, {stored, offered}] of changes) {
      progress?.(name);
      try {
        if (stored !== undefined) await this.google.setOfflineStorage(name, stored, false);
        if (offered !== undefined || (stored && !this.google.isCurated(name))) {
          this.setFontOffered(`google:${name}`, offered ?? true);
        }
      } catch { failed.push(name); }
    }
    await this.registry.persist();
    this.notifyFontAvailability();
    return failed;
  }

  private async moveLocalFontFile(file: TFile, path: string, asset?: FontAsset): Promise<VaultFontChangeFailure["reason"] | undefined> {
    if (path.startsWith(this.registry.folder + "/")) return;
    const {vault, fileManager} = this.plugin.app;
    const folder = this.registry.localFolder;
    const destination = folder + "/" + file.name;
    try {
      await this.google.ensureFolders(folder);
      const mtime = file.stat.mtime;
      if (asset && await fontFingerprint(await vault.readBinary(file)) !== asset.fingerprint) {
        return "FONT_VAULT_MOVE_CHANGED";
      }
      if (await vault.adapter.exists(destination)) return "FONT_VAULT_MOVE_CONFLICT";
      if (folder !== this.registry.localFolder || file.path !== path || file.stat.mtime !== mtime ||
        vault.getFileByPath(path) !== file) return "FONT_VAULT_MOVE_CHANGED";
      await fileManager.renameFile(file, destination);
      this.registry.fileChanged(destination, path);
    } catch {
      return "FONT_VAULT_MOVE_FAILED";
    }
  }

  /** Move managed subfolders with Obsidian's link-aware rename. Return false on a destination conflict. */
  async changeAssetFolder(folder: string): Promise<boolean> {
    if (!isVaultFontPath(folder)) throw Error("Select a folder within the vault");
    if (this.cjkWrite !== undefined) throw Error("Wait for the current built-in font installation to finish");
    const old = this.registry.folder;
    if (old === folder) return true;
    const {vault, fileManager} = this.plugin.app;
    const result = await this.google.moveAssetFolder(async () => {
      await Promise.allSettled(this.pendingCjk.values());
      const roots = ["Local", "Google Fonts", "Built-in/Xiaolai"].map((name) => ({
        from: `${old}/${name}`, to: `${folder}/${name}`,
      }));
      const moves = roots.flatMap((paths) => {
        const source = vault.getFolderByPath(paths.from);
        return source ? [{...paths, source}] : [];
      });
      if (vault.getFileByPath(folder) || moves.some(({from, to}) =>
        (folder === from || folder.startsWith(from + "/")) || vault.getAbstractFileByPath(to))) return false;
      await this.google.ensureFolders(folder);
      const moved: typeof moves = [];
      try {
        for (const move of moves) {
          const {source, from, to} = move;
          await this.google.ensureFolders(to.slice(0, to.lastIndexOf("/")));
          await fileManager.renameFile(source, to);
          moved.push(move);
          this.registry.fileChanged(to, from);
        }
      } catch (error) {
        for (const {source, from, to} of moved.reverse()) {
          try {
            await fileManager.renameFile(source, from);
            this.registry.fileChanged(from, to);
          } catch (rollbackError: unknown) { errorlog({where: "changeAssetFolder", error: rollbackError}); }
        }
        await this.registry.persist();
        throw error;
      }
      const relocate = (path: string) => {
        const root = roots.find(({from}) => path === from || path.startsWith(from + "/"));
        return root ? root.to + path.slice(root.from.length) : path;
      };
      for (const {from, to} of roots) this.registry.fileChanged(to, from);
      const settings = this.registry.settings;
      if (settings.cjkLocations) settings.cjkLocations = settings.cjkLocations.map(relocate);
      if (this.plugin.settings.fontAssetsPath) this.plugin.settings.fontAssetsPath = relocate(this.plugin.settings.fontAssetsPath);
      settings.folder = folder;
      await this.registry.persist();
      return true;
    });
    if (result) await this.google.loadCatalog();
    this.notifyFontAvailability();
    return result;
  }

  /** Returns the enabled CJK ranges when local CJK font assets are available. */
  public getCJKFontSettings(): { c: boolean; j: boolean; k: boolean } {
    return {
      c: this.plugin.settings.loadChineseFonts,
      j: this.plugin.settings.loadJapaneseFonts,
      k: this.plugin.settings.loadKoreanFonts,
    };
  }

  /** Reads a configured CJK font asset from the vault. */
  public async loadFontFromFile(
    fontName: string,
  ): Promise<ArrayBuffer | undefined> {
    const local = await this.readCjkAsset(fontName);
    if (local || !isXiaolaiSubset(fontName) || !this.google.canDownloadAutomatically() ||
        !this.unregisterFontResolvers) return local;
    const pending = this.pendingCjk.get(fontName);
    if (pending !== undefined) return pending;
    if (this.pendingCjk.size >= 4 || (this.missingCjk.get(fontName) ?? 0) > Date.now() ||
        !this.cjkAssets({ c: true, j: true, k: true }).some((face) => face.uri === fontName)) return;
    const download = this.downloadCjkAsset(fontName);
    this.pendingCjk.set(fontName, download);
    try { return await download; } finally { this.pendingCjk.delete(fontName); }
  }

  private async downloadCjkAsset(fontName: string): Promise<ArrayBuffer | undefined> {
    try {
      const bytes = await this.google.request(FONT_URLS.xiaolai + fontName, 1024 * 1024);
      if (!this.validCjkAsset(bytes) || !this.unregisterFontResolvers || !this.google.canDownloadAutomatically()) return;
      if (this.registry.settings.network === "cache") {
        const folder = this.registry.folder + "/Built-in/Xiaolai";
        const adapter = this.plugin.app.vault.adapter;
        await this.google.ensureFolders(folder);
        const path = folder + "/" + fontName;
        if (this.registry.settings.network === "cache" && !await adapter.exists(path)) await adapter.writeBinary(path, bytes);
        await this.rememberCjkLocation(folder);
      }
      return bytes;
    } catch {
      this.missingCjk.set(fontName, Date.now() + 15000);
    }
  }

  private validCjkAsset(bytes: ArrayBuffer): boolean {
    if (bytes.byteLength < 48) return false;
    const view = new DataView(bytes);
    return view.getUint32(0) === 0x774f4632 && view.getUint32(8) === bytes.byteLength;
  }

  private async readCjkAsset(fontName: string): Promise<ArrayBuffer | undefined> {
    if (!isXiaolaiSubset(fontName)) return;
    const vault = this.plugin.app.vault;
    for (const folder of this.cjkLocations()) {
      if (!folder) continue;
      const file = this.registry.getFile(normalizePath(folder + "/" + fontName));
      if (!file) continue;
      const data = await vault.readBinary(file).catch((): undefined => undefined);
      if (data && this.validCjkAsset(data)) return data;
    }
  }

  private cjkLocations(): Set<string> {
    return new Set([this.registry.folder + "/Built-in/Xiaolai", this.plugin.settings.fontAssetsPath,
      ...(this.registry.settings.cjkLocations ?? [])].filter(Boolean));
  }

  cjkAvailability() {
    const subsets = this.cjkAssets({ c: true, j: true, k: true });
    const folders = [...this.cjkLocations()];
    let hasPreviousAssets = false;
    const files = subsets.flatMap(({uri}) => {
      const currentPath = folders[0] + "/" + uri;
      const file = this.registry.getFile(currentPath) ?? folders.slice(1)
        .map((folder) => this.registry.getFile(folder + "/" + uri)).find(Boolean);
      if (file && file.path !== currentPath) hasPreviousAssets = true;
      return file ? [file] : [];
    });
    return { done: files.length, total: subsets.length, bytes: files.reduce((total, file) => total + file.stat.size, 0), hasPreviousAssets };
  }

  private async rememberCjkLocation(folder: string): Promise<void> {
    const locations = this.registry.settings.cjkLocations ??= [];
    if (!locations.includes(folder)) {
      locations.push(folder);
      await this.registry.persist();
    }
  }

  cjkAssets(languages: {c: boolean; j: boolean; k: boolean}) {
    return getXiaolaiSubsets(this.getRuntimePackage().excalidrawLib.Fonts)
      .filter((face) => isXiaolaiSubset(face.uri) && matchesCJKRange(face, languages));
  }

  async installCjk(languages: {c: boolean; j: boolean; k: boolean}, download: boolean,
    progress: (done: number, total: number, bytes: number) => void): Promise<void> {
    if (this.cjkWrite !== undefined) return this.cjkWrite;
    const install = this.writeCjkAssets(languages, download, progress);
    this.cjkWrite = install;
    try { await install; } finally { this.cjkWrite = undefined; }
  }

  private async writeCjkAssets(languages: {c: boolean; j: boolean; k: boolean}, download: boolean,
    progress: (done: number, total: number, bytes: number) => void): Promise<void> {
    const root = this.registry.folder + "/Built-in/Xiaolai";
    const faces = this.cjkAssets(languages);
    const adapter = this.plugin.app.vault.adapter;
    let done = 0, size = 0;
    for (const {uri} of faces) {
      if (!this.unregisterFontResolvers) return;
      const target = root + "/" + uri;
      let bytes = await this.readCjkAsset(uri);
      if (!bytes && download) bytes = await this.google.request(FONT_URLS.xiaolai + uri, 1024 * 1024);
      if (bytes && this.validCjkAsset(bytes)) {
        if (!await adapter.exists(target)) {
          await this.google.ensureFolders(root);
          await adapter.writeBinary(target, bytes);
          if (await fontFingerprint(await adapter.readBinary(target)) !== await fontFingerprint(bytes)) {
            throw Error("Font asset copy did not verify");
          }
        }
        done++;
        size += bytes.byteLength;
      }
      progress(done, faces.length, size);
    }
    if (download && done !== faces.length) throw Error("Font pack is incomplete");
    if (done) {
      await this.rememberCjkLocation(root);
      await this.initializeFonts();
    }
  }

  /**
   * Loads configured CJK and custom fonts into every open Obsidian document
   * and registers custom font metrics with the shared Excalidraw runtime.
   */
  public async initializeFonts(notify = false): Promise<void> {
    const { excalidrawLib } = this.getRuntimePackage();
    this.unregisterFontResolvers ??= excalidrawLib.registerFontResolvers({
      [VAULT_FONT_PROVIDER]: this.resolveVaultFont,
      google: (family) => this.google.resolve(family),
      [SYSTEM_FONT_PROVIDER]: this.system.resolve,
    });
    if (!this.unregisterLocalFontMigration) {
      this.updateLocalFontMigration();
      this.migrateConfiguredFonts();
      this.reconcileManagedLocalFonts();
      void excalidrawLib.loadGoogleFontCatalog().then(({fonts}) => {
        this.google.setCurated(fonts);
        if (this.unregisterFontResolvers) this.notifyFontAvailability();
      }).catch(() => this.notifyFontAvailability());
    }
    const documents = this.getOpenObsidianDocuments();
    const loadedCjk = await preloadXiaolaiSubsets(
      excalidrawLib.Fonts,
      this.getCJKFontSettings(),
      documents,
      (filename) => this.readCjkAsset(filename),
    );
    if (!this.unregisterFontResolvers) return;
    if (loadedCjk === false) {
      new Notice(
        t("FONTS_LOAD_ERROR") + this.plugin.settings.fontAssetsPath,
        6000,
      );
    }

    if (loadedCjk) {
      documents.forEach((doc) => doc.getElementById(CJK_STYLE_ID)?.remove());
      if (notify) {
        new Notice(t("FONTS_LOADED"));
      }
    }

    //ymjr -- Retain dynamic fonts registered during the session alongside folder fonts.
    const dynamicFonts = Array.from(this.customFonts.values()).filter(
      (f) => f.source !== "folder",
    );
    this.customFonts.clear();
    for (const df of dynamicFonts) {
      this.customFonts.set(df.family, df);
    }

    //ymjr
    const multiFontFolder = this.plugin.settings.multiFontsFolder.trim();
    const fontFiles = multiFontFolder
      ? this.plugin.app.vault
          .getFiles()
          .filter(
            (file) =>
              file.path.startsWith(`${normalizePath(multiFontFolder)}/`) &&
              ["ttf", "woff", "woff2", "otf", "ttc"].includes(
                file.extension.toLowerCase(),
              ),
          )
          .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    for (const file of fontFiles) {
      const font = await getFontDataURL(this.plugin.app, file, "");
      if (!font.dataURL) {
        continue;
      }
      let fontMetrics =
        file.extension.toLowerCase().startsWith("woff") || !font.arrayBuffer
          ? undefined
          : getFontMetrics(font.arrayBuffer);
      if (!fontMetrics) {
        fontMetrics = {
          unitsPerEm: 1000,
          ascender: 750,
          descender: -250,
          lineHeight: 1.2,
        };
      }
      const realFamily =
        font.arrayBuffer
          ? getFontFamilyFromBuffer(font.arrayBuffer) || font.fontName
          : font.fontName;
      this.customFonts.set(realFamily, {
        family: realFamily,
        fileName: file.name,
        dataURL: font.dataURL,
        arrayBuffer: font.arrayBuffer,
        extension: file.extension,
        fontMetrics,
        source: "folder",
      });
      if (realFamily !== font.fontName) {
        this.customFonts.set(font.fontName, {
          family: font.fontName,
          fileName: file.name,
          dataURL: font.dataURL,
          arrayBuffer: font.arrayBuffer,
          extension: file.extension,
          fontMetrics,
          source: "folder",
        });
      }
    }

    const allCustomFonts = Array.from(this.customFonts.values());
    for (const font of allCustomFonts) {
      excalidrawLib.registerLocalFont(
        {
          metrics: font.fontMetrics || {
            unitsPerEm: 1000,
            ascender: 750,
            descender: -250,
            lineHeight: 1.2,
          },
        },
        font.dataURL,
        font.family,
        font.fileName,
      );
    }

    const fontDefinitions: RuntimeFontFaceDefinition[] = allCustomFonts.map(
      (font) => ({
        family: font.family,
        source: `url(${JSON.stringify(font.dataURL)})`,
        descriptors: {
          display: "swap",
          weight: "400",
        },
      }),
    );
    if (fontDefinitions.length > 0) {
      for (const ownerDocument of this.getOpenObsidianDocuments()) {
        await this.registerFontFaces(
          fontDefinitions,
          ownerDocument,
          FONTS_STYLE_ID,
          true,
        );
      }
      this.refreshOpenViews();
    }
    this.fontsReady = true;

    if (notify) {
      new Notice(
        `Excalidraw: ${allCustomFonts.length} ${allCustomFonts.length === 1 ? "font" : "fonts"} loaded`,
      );
    }
  }

  //ymjr
  /**
   * Registers a font at runtime from a vault file, local system path, remote URL, or raw data.
   *
   * @param options - Font registration options
   * @returns The registered font family name
   */
  public async registerFont(options: FontRegistrationOptions): Promise<string> {
    let arrayBuffer: ArrayBuffer | null = null;
    let fileName = options.fileName || "";
    let extension = options.extension || "";
    let source: RegisteredFontData["source"] = "dynamic";

    if (options.file) {
      const file =
        typeof options.file === "string"
          ? this.plugin.app.vault.getFileByPath(normalizePath(options.file)) ||
            this.plugin.app.metadataCache.getFirstLinkpathDest(options.file, "")
          : options.file;
      if (!file || !(file instanceof TFile)) {
        const fileDesc =
          typeof options.file === "string" ? options.file : options.file.path;
        throw new Error(`Font file not found in vault: ${fileDesc}`);
      }
      arrayBuffer = await this.plugin.app.vault.readBinary(file);
      fileName = file.name;
      extension = file.extension;
      source = "vault-file";
    } else if (options.data) {
      if (options.data instanceof Uint8Array) {
        const copy = new Uint8Array(options.data.byteLength);
        copy.set(options.data);
        arrayBuffer = copy.buffer;
      } else {
        arrayBuffer = options.data;
      }
      fileName =
        options.fileName ||
        `${options.name || "custom-font"}.${options.extension || "ttf"}`;
      extension = options.extension || fileName.split(".").pop() || "ttf";
      source = "buffer";
    } else if (options.url) {
      const res = await requestUrl({ url: options.url });
      arrayBuffer = res.arrayBuffer;
      let urlName = "web-font.ttf";
      try {
        const u = new URL(options.url);
        urlName = u.pathname.split("/").pop() || urlName;
      } catch {
        // use fallback urlName
      }
      fileName = options.fileName || urlName;
      extension = options.extension || fileName.split(".").pop() || "ttf";
      source = "url";
    } else if (options.path || options.name) {
      const resolvedPath = options.path
        ? this.resolveSystemFont(options.path) || options.path
        : this.resolveSystemFont(options.name);
      if (resolvedPath) {
        if (DEVICE.isDesktop) {
          try {
            const runtime = getDesktopRuntime();
            const fs = runtime?.require?.("fs");
            if (fs && fs.existsSync(resolvedPath)) {
              const nodeBuf = fs.readFileSync(resolvedPath);
              const copy = new Uint8Array(nodeBuf.byteLength);
              copy.set(nodeBuf);
              arrayBuffer = copy.buffer;
            }
          } catch {
            // fallback to readLocalFileBinary
          }
          if (!arrayBuffer) {
            arrayBuffer = await readLocalFileBinary(resolvedPath);
          }
        }
        if (arrayBuffer) {
          fileName =
            options.fileName ||
            resolvedPath.split(/[/\\]/).pop() ||
            "system-font.ttf";
          extension = options.extension || fileName.split(".").pop() || "ttf";
          source = "system";
        }
      }
    }

    if (!arrayBuffer) {
      throw new Error(
        "registerFont failed: No font data could be loaded from the provided options.",
      );
    }

    let family = options.name || options.fontFamily;
    if (!family) {
      family =
        getFontFamilyFromBuffer(arrayBuffer) ||
        fileName.replace(/\.[^/.]+$/, "");
    }

    if (options.saveToVault) {
      try {
        const targetFolder =
          typeof options.saveToVault === "string"
            ? options.saveToVault
            : this.plugin.settings.multiFontsFolder.trim() ||
              "Excalidraw/Fonts";
        await this.ensureVaultFolder(targetFolder);
        const vaultFilePath = normalizePath(`${targetFolder}/${fileName}`);
        const existing = this.plugin.app.vault.getFileByPath(vaultFilePath);
        if (existing && existing instanceof TFile) {
          await this.plugin.app.vault.modifyBinary(existing, arrayBuffer);
        } else {
          await this.plugin.app.vault.createBinary(vaultFilePath, arrayBuffer);
        }
      } catch (err) {
        console.warn("Excalidraw: Failed to save font to vault:", err);
      }
    }

    let mimeType = options.mimeType;
    if (!mimeType) {
      const extLower = extension.toLowerCase();
      switch (extLower) {
        case "woff":
          mimeType = "application/font-woff";
          break;
        case "woff2":
          mimeType = "font/woff2";
          break;
        case "otf":
          mimeType = "font/otf";
          break;
        case "ttf":
        case "ttc":
        default:
          mimeType = "font/ttf";
      }
    }

    const rawDataURL = await getDataURL(arrayBuffer, mimeType);
    const split = rawDataURL.split(";base64,", 2);
    const dataURL = `${split[0]};charset=utf-8;base64,${split[1]}`;

    let fontMetrics =
      extension.toLowerCase().startsWith("woff") || !arrayBuffer
        ? undefined
        : getFontMetrics(arrayBuffer);
    if (!fontMetrics) {
      fontMetrics = {
        unitsPerEm: 1000,
        ascender: 750,
        descender: -250,
        lineHeight: 1.2,
      };
    }

    const { excalidrawLib } = this.getRuntimePackage();
    excalidrawLib.registerLocalFont(
      { metrics: fontMetrics },
      dataURL,
      family,
      fileName,
    );

    this.customFonts.set(family, {
      family,
      fileName,
      dataURL,
      arrayBuffer,
      extension,
      fontMetrics,
      source,
    });

    const fontDefinitions: RuntimeFontFaceDefinition[] = [
      {
        family,
        source: `url(${JSON.stringify(dataURL)})`,
        descriptors: {
          display: "swap",
          weight: "400",
          ...options.descriptors,
        },
      },
    ];

    for (const ownerDocument of this.getOpenObsidianDocuments()) {
      await this.registerFontFaces(
        fontDefinitions,
        ownerDocument,
        `dynamic_font_${family}`,
        true,
      );
    }

    this.refreshOpenViews();
    return family;
  }

  /** Returns all font family names available in Excalidraw and FontManager. */
  public getFontFamilies(): string[] {
    const { excalidrawLib } = this.getRuntimePackage();
    const families = new Set<string>();
    if (excalidrawLib && typeof excalidrawLib.getFontFamilies === "function") {
      for (const fam of excalidrawLib.getFontFamilies()) {
        families.add(fam);
      }
    }
    for (const fam of this.customFonts.keys()) {
      families.add(fam);
    }
    return Array.from(families);
  }

  /** Returns metadata for all currently registered custom runtime fonts. */
  public getRegisteredFonts(): RegisteredFontData[] {
    return Array.from(this.customFonts.values());
  }

  /** Refreshes open Excalidraw views so canvas text elements re-render. */
  public refreshOpenViews(): void {
    interface RefreshableView {
      refresh(): void;
    }
    interface ApiRefreshableView {
      excalidrawAPI: {
        refresh(): void;
      };
    }
    const isRefreshable = (v: object): v is RefreshableView =>
      "refresh" in v && typeof (v as RefreshableView).refresh === "function";
    const isApiRefreshable = (v: object): v is ApiRefreshableView =>
      "excalidrawAPI" in v &&
      typeof (v as ApiRefreshableView).excalidrawAPI === "object" &&
      (v as ApiRefreshableView).excalidrawAPI !== null &&
      typeof (v as ApiRefreshableView).excalidrawAPI.refresh === "function";

    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view && leaf.view.getViewType() === VIEW_TYPE_EXCALIDRAW) {
        const view: object = leaf.view;
        if (isRefreshable(view)) {
          view.refresh();
        } else if (isApiRefreshable(view)) {
          view.excalidrawAPI.refresh();
        }
      }
    });
  }

  private async ensureVaultFolder(folderPath: string): Promise<void> {
    const normalized = normalizePath(folderPath);
    if (!normalized || normalized === "/" || normalized === ".") {
      return;
    }
    const folder = this.plugin.app.vault.getFolderByPath(normalized);
    if (folder) {
      return;
    }
    const parts = normalized.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!this.plugin.app.vault.getFolderByPath(current)) {
        try {
          await this.plugin.app.vault.createFolder(current);
        } catch {
          // Folder may have been created concurrently
        }
      }
    }
  }

  private readFontFamilyFast(
    filePath: string,
    fs: DesktopElectronFS,
  ): string | null {
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, "r");
      const headerBuf = new Uint8Array(4096);
      fs.readSync(fd, headerBuf, 0, 4096, 0);
      const view = new DataView(
        headerBuf.buffer,
        headerBuf.byteOffset,
        headerBuf.byteLength,
      );

      let baseOffset = 0;
      const sig = view.getUint32(0);
      if (sig === 0x74746366) {
        if (view.byteLength < 16) return null;
        baseOffset = view.getUint32(12);
      }

      if (view.byteLength < baseOffset + 12) return null;
      const tableCount = view.getUint16(baseOffset + 4);
      let nameOffset = -1;
      let nameLength = 0;

      for (let i = 0; i < tableCount; i++) {
        const rec = baseOffset + 12 + i * 16;
        if (view.byteLength < rec + 16) break;
        if (view.getUint32(rec) === 0x6e616d65) {
          nameOffset = view.getUint32(rec + 8);
          nameLength = view.getUint32(rec + 12);
          break;
        }
      }

      if (nameOffset === -1 || nameLength <= 6) return null;

      const nameBuf = new Uint8Array(nameLength);
      fs.readSync(fd, nameBuf, 0, nameLength, nameOffset);
      const nView = new DataView(
        nameBuf.buffer,
        nameBuf.byteOffset,
        nameBuf.byteLength,
      );

      const count = nView.getUint16(2);
      const stringOffset = nView.getUint16(4);

      let preferredName: string | null = null;
      let fallbackName: string | null = null;

      for (let i = 0; i < count; i++) {
        const rec = 6 + i * 12;
        if (nView.byteLength < rec + 12) break;
        const platformID = nView.getUint16(rec);
        const languageID = nView.getUint16(rec + 4);
        const nameID = nView.getUint16(rec + 6);
        const length = nView.getUint16(rec + 8);
        const strOff = stringOffset + nView.getUint16(rec + 10);

        if (nView.byteLength < strOff + length) continue;

        if (nameID === 1 || nameID === 4 || nameID === 16) {
          let str = "";
          if (platformID === 3 || platformID === 0) {
            for (let b = 0; b < length; b += 2) {
              str += String.fromCharCode(nView.getUint16(strOff + b));
            }
          } else if (platformID === 1) {
            for (let b = 0; b < length; b++) {
              str += String.fromCharCode(nView.getUint8(strOff + b));
            }
          }
          str = str.trim();
          if (!str) continue;
          if (nameID === 1 && (languageID === 0x0409 || platformID === 0)) {
            return str;
          }
          if (nameID === 1 && !preferredName) preferredName = str;
          if (!fallbackName) fallbackName = str;
        }
      }
      return preferredName || fallbackName;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }
  }

  //ymjr
  /**
   * Scans all installed system fonts across Windows/macOS/Linux font directories.
   * Returns metadata with family name, file name, path, and loaded status.
   */
  public async getSystemFonts(refresh = false): Promise<SystemFontInfo[]> {
    if (!DEVICE.isDesktop) {
      return [];
    }
    const currentLoaded = new Set(
      this.getFontFamilies().map((f) => f.toLowerCase()),
    );
    if (this.cachedSystemFonts && !refresh) {
      return this.cachedSystemFonts.map((f) => ({
        ...f,
        isLoaded: currentLoaded.has(f.family.toLowerCase()),
      }));
    }

    const runtime = getDesktopRuntime();
    const fs = runtime?.require?.("fs");
    const pathModule = runtime?.require?.("path");
    if (!fs || !pathModule) {
      return [];
    }

    const candidateDirs: string[] = [];
    const nodeProcess =
      typeof process !== "undefined" ? process : runtime?.process;
    const env = nodeProcess?.env || {};
    const isWin =
      Platform.isWin ||
      (typeof process !== "undefined" && process.platform === "win32") ||
      DEVICE.isWindows;
    const isMac =
      Platform.isMacOS ||
      (typeof process !== "undefined" && process.platform === "darwin") ||
      DEVICE.isMacOS;

    if (isWin) {
      const winDir =
        env.WINDIR ||
        env.windir ||
        env.SystemRoot ||
        env.SYSTEMROOT ||
        "C:\\Windows";
      candidateDirs.push(pathModule.join(winDir, "Fonts"));
      const localApp =
        env.LOCALAPPDATA || env.LocalAppData || env.localappdata;
      if (localApp) {
        candidateDirs.push(
          pathModule.join(localApp, "Microsoft", "Windows", "Fonts"),
        );
      }
    } else if (isMac) {
      candidateDirs.push(
        "/System/Library/Fonts",
        "/Library/Fonts",
        pathModule.join(env.HOME || "~", "Library/Fonts"),
      );
    } else {
      candidateDirs.push(
        "/usr/share/fonts",
        "/usr/local/share/fonts",
        pathModule.join(env.HOME || "~", ".local/share/fonts"),
      );
    }

    const results: SystemFontInfo[] = [];
    const seenFamilies = new Set<string>();

    for (const dir of candidateDirs) {
      if (!fs.existsSync(dir)) continue;
      try {
        const entries = fs.readdirSync(dir);
        for (const entry of entries) {
          if (!/\.(ttf|ttc|otf|woff2)$/i.test(entry)) continue;
          const fullPath = pathModule.join(dir, entry);
          const family =
            this.readFontFamilyFast(fullPath, fs) ||
            entry.replace(/\.[^/.]+$/, "");
          const key = family.toLowerCase();
          if (!seenFamilies.has(key)) {
            seenFamilies.add(key);
            results.push({
              family,
              fileName: entry,
              path: fullPath,
              isLoaded: currentLoaded.has(key),
            });
          }
        }
      } catch {
        // ignore unreadable directory
      }
    }

    results.sort((a, b) => a.family.localeCompare(b.family));
    this.cachedSystemFonts = results;
    return results;
  }

  //ymjr
  /**
   * Scans elements for any custom fonts that are not currently registered.
   */
  public getUnregisteredSceneFonts(
    elements: readonly ExcalidrawElement[],
  ): UnregisteredFontResult[] {
    const textElements = elements.filter(
      (el): el is ExcalidrawTextElement => el.type === "text" && !el.isDeleted,
    );
    if (textElements.length === 0) {
      return [];
    }

    const currentFamilies = new Set(
      this.getFontFamilies().map((f) => f.toLowerCase()),
    );
    const BUILTIN_IDS = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const missingMap = new Map<string, { count: number; elementIds: string[] }>();

    for (const el of textElements) {
      const fam = el.fontFamily;
      if (typeof fam === "number") {
        if (!BUILTIN_IDS.has(fam)) {
          const key = String(fam);
          const entry = missingMap.get(key) || { count: 0, elementIds: [] };
          entry.count++;
          entry.elementIds.push(el.id);
          missingMap.set(key, entry);
        }
      } else if (typeof fam === "string" && fam.trim()) {
        const trimmed = fam.trim();
        if (
          trimmed.startsWith(`${VAULT_FONT_PROVIDER}:`) ||
          trimmed.startsWith("google:") ||
          systemFontName(trimmed) !== undefined
        ) {
          continue;
        }
        if (!currentFamilies.has(trimmed.toLowerCase())) {
          const entry = missingMap.get(trimmed) || { count: 0, elementIds: [] };
          entry.count++;
          entry.elementIds.push(el.id);
          missingMap.set(trimmed, entry);
        }
      }
    }

    return Array.from(missingMap.entries()).map(([family, data]) => ({
      family,
      count: data.count,
      elementIds: data.elementIds,
    }));
  }

  /**
   * Ensures that all custom fonts referenced by text elements in a scene are loaded.
   * Auto-resolves missing fonts on-the-fly from the local system or vault.
   */
  public async ensureSceneFonts(
    elements: readonly ExcalidrawElement[],
    saveToVault = false,
  ): Promise<{ resolved: string[]; failed: string[] }> {
    const missing = this.getUnregisteredSceneFonts(elements);
    const resolved: string[] = [];
    const failed: string[] = [];

    if (missing.length === 0) {
      return { resolved, failed };
    }

    const currentFamilies = new Set(
      this.getFontFamilies().map((f) => f.toLowerCase()),
    );

    for (const item of missing) {
      const fam = item.family;
      try {
        // 1. Try resolving from system font
        const systemPath = this.resolveSystemFont(fam);
        if (systemPath) {
          await this.registerFont({
            path: systemPath,
            name: fam,
            saveToVault,
          });
          currentFamilies.add(fam.toLowerCase());
          resolved.push(fam);
          continue;
        }

        // 2. Try resolving from vault files (by linkpath or filename)
        const file = this.plugin.app.metadataCache.getFirstLinkpathDest(
          fam,
          "",
        );
        if (file && file instanceof TFile) {
          await this.registerFont({
            file,
            name: fam,
            saveToVault,
          });
          currentFamilies.add(fam.toLowerCase());
          resolved.push(fam);
          continue;
        }

        failed.push(fam);
      } catch (err) {
        console.warn(
          `Excalidraw: Failed to auto-load scene font "${fam}":`,
          err,
        );
        failed.push(fam);
      }
    }

    return { resolved, failed };
  }

  private resolveSystemFont(nameOrPath?: string): string | null {
    if (!DEVICE.isDesktop || !nameOrPath) {
      return null;
    }
    try {
      const runtime = getDesktopRuntime();
      const fs = runtime?.require?.("fs");
      const pathModule = runtime?.require?.("path");
      if (!fs || !pathModule) {
        return null;
      }

      if (fs.existsSync(nameOrPath)) {
        return nameOrPath;
      }

      const cleanName = nameOrPath.trim();
      const lower = cleanName.toLowerCase();

      // Check in cached system fonts
      if (this.cachedSystemFonts) {
        const match = this.cachedSystemFonts.find(
          (f) =>
            f.family.toLowerCase() === lower ||
            f.fileName.toLowerCase() === lower ||
            f.fileName.toLowerCase().replace(/\.[^/.]+$/, "") === lower,
        );
        if (match && fs.existsSync(match.path)) {
          return match.path;
        }
      }

      const candidateDirs: string[] = [];
      const nodeProcess =
        typeof process !== "undefined" ? process : runtime?.process;
      const env = nodeProcess?.env || {};
      const isWin =
        Platform.isWin ||
        (typeof process !== "undefined" && process.platform === "win32") ||
        DEVICE.isWindows;
      const isMac =
        Platform.isMacOS ||
        (typeof process !== "undefined" && process.platform === "darwin") ||
        DEVICE.isMacOS;

      if (isWin) {
        const winDir =
          env.WINDIR ||
          env.windir ||
          env.SystemRoot ||
          env.SYSTEMROOT ||
          "C:\\Windows";
        candidateDirs.push(pathModule.join(winDir, "Fonts"));
        const localApp =
          env.LOCALAPPDATA || env.LocalAppData || env.localappdata;
        if (localApp) {
          candidateDirs.push(
            pathModule.join(localApp, "Microsoft", "Windows", "Fonts"),
          );
        }
      } else if (isMac) {
        candidateDirs.push(
          "/System/Library/Fonts",
          "/Library/Fonts",
          pathModule.join(env.HOME || "~", "Library/Fonts"),
        );
      } else {
        candidateDirs.push(
          "/usr/share/fonts",
          "/usr/local/share/fonts",
          pathModule.join(env.HOME || "~", ".local/share/fonts"),
        );
      }

      const mappedFileName = SYSTEM_FONT_MAP[lower] || cleanName;

      for (const dir of candidateDirs) {
        if (!fs.existsSync(dir)) continue;
        const directFile = pathModule.join(dir, mappedFileName);
        if (fs.existsSync(directFile)) {
          return directFile;
        }
        if (!mappedFileName.includes(".")) {
          for (const ext of [".ttf", ".ttc", ".otf", ".woff2"]) {
            const extFile = pathModule.join(dir, mappedFileName + ext);
            if (fs.existsSync(extFile)) {
              return extFile;
            }
          }
        }
      }
    } catch {
      // Fallback
    }
    return null;
  }

  //ymjr
  private async registerFontFaces(
    definitions: RuntimeFontFaceDefinition[],
    ownerDocument: Document,
    registrationId: string,
    preload = false,
  ): Promise<void> {
    const ownerWindow = ownerDocument.defaultView;
    const FontFaceConstructor: typeof FontFace | undefined = ownerWindow
      ? Reflect.get(ownerWindow, "FontFace")
      : undefined;
    if (!FontFaceConstructor) {
      throw new Error("FontFace is unavailable in the target document.");
    }

    const newFaces = definitions.map(
      ({ family, source, descriptors }) =>
        new FontFaceConstructor(family, source, descriptors),
    );
    if (preload) {
      await Promise.all(newFaces.map((face) => face.load()));
    }

    let registrations = this.registeredFontFaces.get(ownerDocument);
    if (!registrations) {
      registrations = new Map<string, FontFace[]>();
      this.registeredFontFaces.set(ownerDocument, registrations);
    }
    const oldFaces = registrations.get(registrationId) ?? [];
    newFaces.forEach((face) => ownerDocument.fonts.add(face));
    oldFaces.forEach((face) => ownerDocument.fonts.delete(face));
    registrations.set(registrationId, newFaces);

    // Remove a stylesheet left by an earlier in-session implementation.
    ownerDocument.getElementById(registrationId)?.remove();
  }

  /** Removes custom and CJK font registrations from all open documents. */
  public removeFonts(): void {
    const documents = this.getOpenObsidianDocuments();
    const fonts = this.unregisterFontResolvers && this.getRuntimePackage().excalidrawLib.Fonts;
    const vaultFontFaces = fonts
      ? [...fonts.registered]
        .flatMap(([family, entry]) =>
          typeof family === "string" && (family.startsWith(`${VAULT_FONT_PROVIDER}:`) || family.startsWith("google:") ||
            systemFontName(family) !== undefined)
            ? entry.fontFaces.map(({ fontFace }) => fontFace)
            : [],
        )
      : [];
    if (fonts) {
      const fontSets = documents.map((doc) => doc.fonts);
      getXiaolaiSubsets(fonts).forEach(({face}) => face.clearManagedFace(fontSets));
    }
    this.unregisterFontResolvers?.();
    this.unregisterFontResolvers = undefined;
    this.unregisterLocalFontMigration?.();
    this.unregisterLocalFontMigration = undefined;
    documents.forEach((ownerDocument) => {
      //ymjr -- Remove dynamically registered custom FontFaces as well.
      const registrations = this.registeredFontFaces.get(ownerDocument);
      registrations?.forEach((faces) => {
        faces.forEach((face) => ownerDocument.fonts.delete(face));
      });
      this.registeredFontFaces.delete(ownerDocument);
      const oldCustomFontStylesheet = ownerDocument.getElementById(FONTS_STYLE_ID);
      if (oldCustomFontStylesheet) {
        ownerDocument.head.removeChild(oldCustomFontStylesheet);
      }
      vaultFontFaces.forEach((face) => ownerDocument.fonts.delete(face));
      const oldCJKFontStylesheet = ownerDocument.getElementById(CJK_STYLE_ID);
      if (oldCJKFontStylesheet) {
        ownerDocument.head.removeChild(oldCJKFontStylesheet);
      }
    });
  }

  public destroy(): void {
    this.removeFonts();
    this.google.destroy();
    this.system.destroy();
    this.registry.destroy();
    this.fontAvailabilityListeners.clear();
  }

  private getOpenObsidianDocuments(): Document[] {
    const visitedDocuments = new Set<Document>([mainDocument]);
    this.plugin.app.workspace.iterateAllLeaves((leaf) => {
      const ownerDocument = DEVICE.isMobile
        ? mainDocument
        : leaf.view.containerEl.ownerDocument;
      if (!ownerDocument || visitedDocuments.has(ownerDocument)) {
        return;
      }
      visitedDocuments.add(ownerDocument);
    });
    return Array.from(visitedDocuments);
  }
}
