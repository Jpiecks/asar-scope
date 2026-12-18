# asar-scope

**A read-only auditor for packaged Electron apps.**

Point it at any Electron application and it tells you what the app actually ships:
the real `package.json`, the file tree, and a ranked list of things worth a second
look — runtime `eval`, child-process execution, oversized embedded base64 blobs,
hard-coded endpoints, and which unpacked native modules are sitting outside the
archive where nobody looks.

It never modifies the archive, never executes code from it, and never touches the
network.

```
$ asar-scope audit "C:\Program Files\SomeApp"

asar-scope // static ASAR audit
  app       some-app @ 0.3.3
  entries   263 files, 0 symlinks, 0 unpacked
  size      2.1 MB payload, 66.8 KB index

  findings: 2

  [INFO] Hard-coded endpoints [network-endpoints]
     src/main.js references 1 remote URL(s)
     | https://discord.com/api/applications/detectable
```

## Why

`app.asar` is the part of an Electron app users never see but every attacker can
read. Reviewing it by hand means writing a throwaway pickle parser every time, then
grepping a 300 MB blob and hoping you spot the interesting line.

asar-scope is that work, done once, with bounds checks.

## Install

```powershell
npm install
npm run build
node dist/src/cli.js --help
```

Or link it globally to get the `asar-scope` command:

```powershell
npm link
asar-scope audit .
```

Requires Node 20.11+.

## Commands

| Command | Does |
| --- | --- |
| `asar-scope info <app\|app.asar>` | app identity, entry counts, payload size, finding tally |
| `asar-scope audit <app\|app.asar>` | full report. `-f json\|markdown`, `--fail-on <level>`, `--app-only` |
| `asar-scope list <app\|app.asar> [-l]` | entry list, `-l` adds size and flags |
| `asar-scope cat <app\|app.asar> <path>` | print one file from the archive |
| `asar-scope extract <app\|app.asar> [-o dir] [--filter <s>]` | materialise the tree on disk |
| `asar-scope diff <old.asar> <new.asar>` | added / removed / changed between two builds |
| `asar-scope locate <path>` | find `app.asar` under a directory |

`<app|app.asar>` accepts an `app.asar` file, the `resources/` directory, the app
directory, or a parent directory that merely contains a packaged app.

### Exit codes

`0` clean · `1` usage or I/O error · `2` a finding met the `--fail-on` threshold.

That last one is the point of `--fail-on`: it makes the audit usable as a CI gate.

```powershell
asar-scope audit dist/win-unpacked --fail-on high --app-only
```

- `--app-only` drops findings that come from `node_modules`. Your dependencies'
  use of `child_process` is not news; your own `main.js` using it might be.

## Rules

| id | severity | what it means |
| --- | --- | --- |
| `shell-exec` | high | the code can start external processes |
| `dynamic-code-eval` | medium | code is compiled at runtime (`eval`, `new Function`) |
| `payload-in-base64` | medium | a 600+ character base64 literal is embedded |
| `network-endpoints` | info | hard-coded remote URLs, localhost excluded |
| `electron-fuses` | info | the archive mentions Electron fuse configuration |

Rules are static pattern rules, so treat a hit as a question to ask, not a verdict.
`[HIGH]` on `src/main.js` and `[HIGH]` inside `node_modules/electron-updater` mean
very different things — which is what `--app-only` is for.

## The parser

ASAR is not an archive format so much as a JSON index in front of concatenated
bytes. Each file is `[size][offset]` into the blob after the index, and the index
itself is a Chromium `Pickle`. The layout:

```
[4] payload size (always 4)
[4] header size
[header size] pickle: [4] payload len, [4] json len, [json], [padding]
[rest] file data, 4-byte aligned
```

Everything in `src/asar/` is bounds-checked: a truncated index, an implausible
header size or a short read throws instead of returning mangled bytes. Extraction
rejects absolute paths, `..` segments and drive letters, and refuses to write
outside the chosen output directory.

## Development

```powershell
npm test     # builds, then runs the suite against generated fixtures
npm run dev  # tsc in watch mode
```

Tests write real ASAR archives to a temp directory with an independent writer
(`test/fixture.ts`) and read them back, so the parser is checked against the format
rather than against its own assumptions. The suite caught two padding bugs in the
first version of the reader, which is exactly why the fixture writer is not shared
code with the reader.

## Scope

Read-only by design. asar-scope does not patch archives, does not modify the
applications it inspects, and does not bypass licensing, pairing or update checks in
any software. Use it on builds you own or have permission to examine.

## License

MIT. See [LICENSE](LICENSE).
