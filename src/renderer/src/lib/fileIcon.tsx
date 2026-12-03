import {
  Binary,
  Database,
  Disc,
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileImage,
  FileJson,
  FileLock,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideo,
  Folder,
  KeyRound,
  Link2,
  Package,
  Presentation,
  ShieldCheck,
  type LucideIcon
} from 'lucide-react'

/**
 * A file's icon, chosen from its name.
 *
 * Remote SFTP entries have no path on this machine, so the OS icon APIs
 * (app.getFileIcon and friends) cannot answer for them, and answering only for
 * local files would make one listing show two icon languages. This table
 * instead maps the extensions people actually meet — source, config, media,
 * archives, documents, certificates, disk images — to one icon set, so the
 * same file looks the same whether it is here or on a server. Unknown types
 * keep the plain file icon rather than inventing a meaning.
 */
interface Kind {
  icon: LucideIcon
  color: string
}

const CODE: Kind = { icon: FileCode, color: 'var(--ws-blue)' }
const CONFIG: Kind = { icon: FileCog, color: 'var(--db-clickhouse)' }
const JSON_KIND: Kind = { icon: FileJson, color: 'var(--db-clickhouse)' }
const TEXT: Kind = { icon: FileText, color: 'var(--text-muted)' }
const SHEET: Kind = { icon: FileSpreadsheet, color: 'var(--ok)' }
const SLIDES: Kind = { icon: Presentation, color: 'var(--host-rust)' }
const IMAGE: Kind = { icon: FileImage, color: 'var(--db-redis)' }
const VIDEO: Kind = { icon: FileVideo, color: 'var(--host-violet)' }
const AUDIO: Kind = { icon: FileAudio, color: 'var(--host-pink)' }
const ARCHIVE: Kind = { icon: FileArchive, color: 'var(--warn)' }
const SHELL: Kind = { icon: FileTerminal, color: 'var(--host-jade)' }
const BINARY: Kind = { icon: Binary, color: 'var(--text-faint)' }
const PACKAGE: Kind = { icon: Package, color: 'var(--host-blue)' }
const DISK: Kind = { icon: Disc, color: 'var(--host-blue)' }
const DATABASE: Kind = { icon: Database, color: 'var(--db-postgres)' }
const KEY: Kind = { icon: KeyRound, color: 'var(--warn)' }
const CERT: Kind = { icon: ShieldCheck, color: 'var(--host-jade)' }
const LOCK: Kind = { icon: FileLock, color: 'var(--text-faint)' }
const FONT: Kind = { icon: FileType, color: 'var(--host-olive)' }

const EXTENSIONS: Record<string, Kind> = {}

function add(kind: Kind, extensions: string): void {
  for (const ext of extensions.split(' ')) EXTENSIONS[ext] = kind
}

add(CODE, 'js mjs cjs jsx ts tsx py pyw pyi rb php go rs c h cc cpp cxx hpp hh hxx java kt kts swift cs scala groovy lua pl pm r jl dart ex exs erl hs clj cljs fs fsx vue svelte astro elm zig nim v')
add(CODE, 'html htm xhtml css scss sass less styl')
add(SHELL, 'sh bash zsh fish ksh ps1 psm1 bat cmd')
add(CONFIG, 'ini cfg conf config properties toml env editorconfig gitignore gitattributes dockerignore npmrc yarnrc')
add(JSON_KIND, 'json json5 jsonc jsonl ndjson')
add(CONFIG, 'yaml yml')
add(CONFIG, 'xml xsd xsl xslt plist')
add(TEXT, 'txt text md markdown mdown rst adoc asciidoc log nfo tex bib org')
add(TEXT, 'pdf doc docx odt rtf pages wpd')
add(SHEET, 'csv tsv xls xlsx xlsm ods numbers')
add(SLIDES, 'ppt pptx pps ppsx odp key')
add(IMAGE, 'png jpg jpeg jpe gif webp avif bmp ico svg tif tiff heic heif jxl psd xcf raw cr2 cr3 nef arw dng')
add(VIDEO, 'mp4 m4v mkv avi mov webm wmv flv mpg mpeg mpe 3gp 3g2 ts mts m2ts ogv')
add(AUDIO, 'mp3 wav flac ogg oga opus m4a aac wma aiff aif mid midi amr')
add(ARCHIVE, 'zip rar 7z tar gz tgz tbz2 bz2 xz txz zst zstd lz lz4 lzh ace jar war ear')
add(PACKAGE, 'deb rpm apk ipa appimage snap flatpak pkg mpkg')
add(BINARY, 'exe msi dll so dylib bin out o a lib obj class pyc pyo wasm')
add(KEY, 'key pem p12 pfx p7b p7c jks keystore gpg asc sig kdbx')
add(CERT, 'crt cer der csr')
add(LOCK, 'lock')
add(FONT, 'ttf otf woff woff2 eot fon fnt')
add(DISK, 'iso img dmg vhd vhdx vmdk qcow qcow2 vdi')
add(DATABASE, 'db sqlite sqlite3 mdb accdb dbf parquet avro orc')
add(ARCHIVE, 'torrent')

/** Names that are files without an extension, or whose extension lies. */
const NAMES: Record<string, Kind> = {
  dockerfile: CONFIG,
  containerfile: CONFIG,
  makefile: CONFIG,
  cmakelists: CONFIG,
  gradlew: SHELL,
  '.bashrc': SHELL,
  '.bash_profile': SHELL,
  '.zshrc': SHELL,
  '.zprofile': SHELL,
  '.profile': SHELL,
  '.env': CONFIG,
  '.gitignore': CONFIG,
  '.gitattributes': CONFIG,
  '.editorconfig': CONFIG,
  '.npmrc': CONFIG,
  '.yarnrc': CONFIG,
  '.dockerignore': CONFIG,
  '.htaccess': CONFIG,
  license: TEXT,
  licence: TEXT,
  readme: TEXT,
  changelog: TEXT,
  notice: TEXT,
  copying: TEXT,
  authors: TEXT,
  '.ds_store': BINARY
}

function extensionOf(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  if (dot <= 0 || dot === lower.length - 1) return ''
  return lower.slice(dot + 1)
}

/** Compound suffixes that decide the icon on their own. */
function kindOf(name: string): Kind | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tar.bz2') || lower.endsWith('.tar.xz') || lower.endsWith('.tar.zst')) {
    return ARCHIVE
  }
  const matched = NAMES[lower] ?? NAMES[lower.replace(/\.[^.]+$/, '')]
  if (matched) return matched
  const ext = extensionOf(lower)
  return ext ? EXTENSIONS[ext] ?? null : null
}

export function FileTypeIcon({
  name,
  dir,
  link,
  size = 15
}: {
  name: string
  dir?: boolean
  link?: boolean
  size?: number
}): React.JSX.Element {
  if (dir) return <Folder size={size} style={{ color: 'var(--warn)' }} />
  if (link) return <Link2 size={size} className="faint" />
  const kind = kindOf(name)
  if (!kind) return <File size={size} className="faint" />
  const Icon = kind.icon
  return <Icon size={size} style={{ color: kind.color }} />
}
