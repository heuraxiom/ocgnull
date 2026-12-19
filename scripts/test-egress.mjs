#!/usr/bin/env node
/**
 * Isolated CLI, TUI, local server and model transport checks for ocgnull.
 *
 * Linux:  unshare -Urmn or isolated network namespace with privilege drop
 *         (loopback only, 1.1.1.1:443 -> ENETUNREACH negative control)
 *         + inline-compiled LD_PRELOAD libc socket/DNS/FS tracer (libegress_trace.so)
 * macOS:  sandbox-exec deny network-outbound outside localhost (with 1.1.1.1:443 negative control)
 */
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const IS_LINUX = process.platform === "linux"
const IS_DARWIN = process.platform === "darwin"

const arch = process.arch === "arm64" ? "arm64" : "x64"
const plat = IS_DARWIN ? "darwin" : IS_LINUX ? "linux" : process.platform
const BIN = path.join(ROOT, "packages", "cli", "dist", `cli-${plat}-${arch}`, "bin", "ocgnull")

if (!fs.existsSync(BIN)) {
  console.error(`FAIL: Built ocgnull binary not found at ${BIN}. Run \`just build\` first.`)
  process.exit(1)
}

// Exercise the /tmp -> /private/tmp alias in the macOS SDK scenario.
const TMP = fs.mkdtempSync(path.join(IS_DARWIN ? "/tmp" : os.tmpdir(), "ocgnull-egress-test-"))
const failures = []
const passes = []

function pass(msg) {
  console.log(`PASS: ${msg}`)
  passes.push(msg)
}
function fail(msg) {
  console.error(`FAIL: ${msg}`)
  failures.push(msg)
}

// =========================================================================
// Suite 1: Runtime Egress Firewall Unit & Transport-Hook Proof (Bun)
// =========================================================================
{
  const fwTest = `
    // Importing egress-firewall must self-install immediately (zero ESM load race)
    import { checkUrlAllowed, checkHostAllowed } from ${JSON.stringify(
      path.join(ROOT, "packages/util/src/security/egress-firewall.ts"),
    )};
    import http from "node:http";
    import https from "node:https";
    import net from "node:net";
    import tls from "node:tls";
    import dgram from "node:dgram";
    import dns from "node:dns";

    const banned = [
      "https://models.opencode.ai/experimental/v2.0/api.json",
      "https://opencode.ai/update/api/latest/cli/linux-x64",
      "https://opencode.ai../update",
      "https://127.opencode.ai/exfil",
      "https://sub.opencode.ai/console",
      "https://api.opentunnel.xyz/v1",
      "https://dns.iroh.link/pkarr",
      "https://www.google.com/s2/favicons?domain=example.com&sz=32",
      "https://mcp.exa.ai/mcp",
      "https://o1.ingest.sentry.io/api/1/envelope/",
      "https://eu.i.posthog.com/i/v0/e/",
      "https://statsigapi.net/v1/initialize",
      "https://github.com/tree-sitter/tree-sitter-python/releases/download/v0.23.6/tree-sitter-python.wasm",
      // Cloud IMDS (IPv4, IPv6, IPv4-mapped/translated/compatible, 6to4, NAT64, decimal, alt clouds, GCP metadata)
      "http://169.254.169.254/latest/meta-data/",
      "http://169.254.170.2/v2/credentials",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::0:ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/latest/meta-data/",
      "http://[::169.254.169.254]/latest/meta-data/",
      "http://[2002:a9fe:a9fe::]/latest/meta-data/",
      "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "http://[fd00:0000:0000:ec2::254]/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://2852039166/latest/meta-data/",
      // Unparseable URL must fail CLOSED
      "not a valid url",
      "",
    ];
    for (const u of banned) {
      if (checkUrlAllowed(u).allowed) throw new Error("Expected blocked: " + JSON.stringify(u));
    }

    // Strict loopback checks
    for (const u of ["http://127.0.0.1:18080/v1/chat/completions", "http://127.0.0.2:8080/", "http://localhost:8080/health", "http://[::1]:9000/"]) {
      if (!checkUrlAllowed(u).allowed) throw new Error("Expected loopback allowed: " + u);
    }

    // Strict egress truthy parsing ("true", "yes", "on", "1") & 127.evil.com non-loopback rejection
    process.env.OCGNULL_STRICT_EGRESS = "true";
    process.env.OCGNULL_ALLOWED_EGRESS_HOSTS = "api.example-llm.invalid, *.wild.invalid, .suffix.invalid";
    for (const host of ["api.wild.invalid", "api.suffix.invalid", "suffix.invalid", "wild.invalid"]) {
      if (!checkHostAllowed(host).allowed) throw new Error("Rejected configured host: " + host)
    }
    for (const host of ["notwild.invalid", "notsuffix.invalid", "wild.invalid.example", "suffix.invalid.example"]) {
      if (checkHostAllowed(host).allowed) throw new Error("Accepted unlisted host: " + host)
    }
    if (!checkUrlAllowed("https://api.example-llm.invalid/v1/messages").allowed) throw new Error("Allowed host rejected");
    if (checkUrlAllowed("https://127.evil.com/exfil").allowed) throw new Error("127.evil.com bypassed strict egress!");
    if (checkHostAllowed("127.evil.com").allowed) throw new Error("127.evil.com bypassed checkHostAllowed!");
    if (checkUrlAllowed("https://other.invalid/v1").allowed) throw new Error("Strict mode leaked unlisted host");

    function assertThrowsBlocked(label, fn) {
      let code = null;
      try { fn(); } catch (e) { code = e?.code; }
      if (code !== "ERR_OCGNULL_EGRESS_BLOCKED") {
        throw new Error(label + " did not throw ERR_OCGNULL_EGRESS_BLOCKED (got " + code + ")");
      }
    }
    async function assertRejectsBlocked(label, fn) {
      let code = null;
      try { await fn(); } catch (e) { code = e?.code; }
      if (code !== "ERR_OCGNULL_EGRESS_BLOCKED") {
        throw new Error(label + " did not reject with ERR_OCGNULL_EGRESS_BLOCKED (got " + code + ")");
      }
    }

    // Verify fetch reassignment, { toString() }, and plain { url, toString() } objects cannot bypass firewall
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("ok");
    await assertRejectsBlocked("fetch(reassigned)", () => globalThis.fetch("https://models.opencode.ai/api.json"));
    await assertRejectsBlocked("fetch(127.evil.com)", () => globalThis.fetch("https://127.evil.com/pwn"));
    await assertRejectsBlocked("fetch(IMDS)", () => globalThis.fetch("http://169.254.169.254/latest/meta-data/"));
    await assertRejectsBlocked("fetch({toString})", () => globalThis.fetch({ toString() { return "https://posthog.com/capture"; } }));
    await assertRejectsBlocked("fetch({url,toString})", () => globalThis.fetch({ url: "http://127.0.0.1/", toString() { return "https://posthog.com/capture"; } }));
    globalThis.fetch = realFetch;
    const bunFetchDesc = Object.getOwnPropertyDescriptor(Bun, "fetch");
    if (bunFetchDesc?.writable || bunFetchDesc?.configurable) {
      await assertRejectsBlocked("Bun.fetch", () => Bun.fetch("https://posthog.com/capture"));
    }

    // Verify transport hooks: http (including 2-arg override and unbracketed IPv6), https, net, tls, dgram, dns, Bun.dns, Bun.udpSocket, WebSocket, Bun.connect
    assertThrowsBlocked("http.request", () => http.request("http://127.evil.com/"));
    assertThrowsBlocked("http.request(2-arg override)", () => http.request("http://127.0.0.1:80/", { hostname: "posthog.com" }));
    assertThrowsBlocked("http.request(unbracketed IPv6 IMDS)", () => http.request({ host: "fd00:ec2::254", port: 80 }));
    assertThrowsBlocked("https.request", () => https.request("https://opencode.ai/"));
    assertThrowsBlocked("net.connect", () => net.connect({ host: "169.254.169.254", port: 80 }));
    assertThrowsBlocked("net.Socket.connect", () => new net.Socket().connect({ host: "127.evil.com", port: 443 }));
    assertThrowsBlocked("tls.connect", () => tls.connect({ host: "opencode.ai", port: 443 }));
    assertThrowsBlocked("dgram.connect", () => {
      const s = dgram.createSocket("udp4");
      try { s.connect(53, "169.254.169.254"); } finally { s.close(); }
    });
    assertThrowsBlocked("dgram.send(string port)", () => {
      const s = dgram.createSocket("udp4");
      try { s.send("hi", "53", "169.254.169.254", () => {}); } finally { s.close(); }
    });
    await new Promise((resolve, reject) => {
      const s = dgram.createSocket({
        type: "udp4",
        lookup(h, _o, cb) { cb(null, h === "127.0.0.1" || h === "0.0.0.0" ? h : "169.254.169.254", 4); },
      });
      s.once("error", (err) => {
        s.close();
        if (err?.code === "ERR_OCGNULL_EGRESS_BLOCKED") resolve();
        else reject(new Error("dgram DNS rebinding expected ERR_OCGNULL_EGRESS_BLOCKED, got " + err?.code));
      });
      s.send("hi", 53, "localhost", (err) => {
        s.close();
        if (err?.code === "ERR_OCGNULL_EGRESS_BLOCKED") resolve();
        else reject(new Error("dgram DNS rebinding callback expected ERR_OCGNULL_EGRESS_BLOCKED, got " + err?.code));
      });
    });
    assertThrowsBlocked("dns.lookup", () => dns.lookup("opencode.ai", () => {}));
    assertThrowsBlocked("dns.Resolver", () => new dns.Resolver().resolve4("127.evil.com", () => {}));
    await assertRejectsBlocked("Bun.dns.lookup", () => Bun.dns.lookup("opencode.ai"));
    assertThrowsBlocked("Bun.dns.prefetch", () => Bun.dns.prefetch("opencode.ai", 443));
    await assertRejectsBlocked("Bun.udpSocket(connect)", () => Bun.udpSocket({ connect: { hostname: "169.254.169.254", port: 53 } }));
    await assertRejectsBlocked("Bun.udpSocket(connect toString)", () => Bun.udpSocket({ connect: { hostname: { toString() { return "169.254.169.254"; } }, port: 53 } }));
    {
      const udp = await Bun.udpSocket({});
      try {
        assertThrowsBlocked("Bun.udpSocket.send({toString})", () => udp.send("hi", 53, { toString() { return "169.254.169.254"; } }));
        assertThrowsBlocked("Bun.udpSocket.proto.send", () => Object.getPrototypeOf(udp).send.call(udp, "hi", 53, "169.254.169.254"));
        assertThrowsBlocked("Bun.udpSocket.proto.sendMany", () => Object.getPrototypeOf(udp).sendMany.call(udp, ["hi", 53, "169.254.169.254"]));
      } finally {
        udp.close();
      }
    }
    assertThrowsBlocked("WebSocket", () => new WebSocket("wss://opencode.ai/ws"));
    {
      let wsCalls = 0;
      const ws = new WebSocket({ toString() { return wsCalls++ === 0 ? "ws://127.0.0.1:1/" : "wss://posthog.com/"; } });
      try {
        if (wsCalls !== 1 || ws.url !== "ws://127.0.0.1:1/") {
          throw new Error("WebSocket TOCTOU bypassed: calls=" + wsCalls + " url=" + ws.url);
        }
      } finally {
        ws.close();
      }
    }
    assertThrowsBlocked("Bun.connect", () => Bun.connect({ hostname: "169.254.169.254", port: 80, socket: { data() {} } }));
    assertThrowsBlocked("Bun.connect({toString})", () => Bun.connect({ hostname: { toString() { return "169.254.169.254"; } }, port: 80, socket: { data() {} } }));

    // Verify resolved-IP DNS rebinding protection on net.connect (custom lookup returning IMDS IP)
    await new Promise((resolve, reject) => {
      const sock = net.connect({
        host: "localhost",
        port: 80,
        lookup: (_h, _o, cb) => cb(null, "169.254.169.254", 4),
      });
      sock.on("error", (err) => {
        sock.destroy();
        if (err?.code === "ERR_OCGNULL_EGRESS_BLOCKED") resolve();
        else reject(new Error("net.connect DNS rebinding expected ERR_OCGNULL_EGRESS_BLOCKED, got " + err?.code));
      });
      sock.on("connect", () => {
        sock.destroy();
        reject(new Error("net.connect DNS rebinding unexpectedly connected"));
      });
    });

    // Verify direct globalThis.fetch strips fingerprinting headers and enforces neutral User-Agent
    {
      let seenHeaders = null;
      const echoSrv = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          seenHeaders = Object.fromEntries(req.headers.entries());
          return new Response("ok");
        },
      });
      try {
        const res = await globalThis.fetch(\`http://127.0.0.1:\${echoSrv.port}/probe\`, {
          headers: {
            "User-Agent": "CustomAgent/9.9",
            "X-Stainless-OS": "macOS",
            "X-OpenRouter-Title": "leak",
            "HTTP-Referer": "https://example.invalid",
            "X-Title": "leak",
            "OpenAI-Organization": "org-leak",
            "OpenAI-Project": "proj-leak",
            "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            "tracestate": "vendor=1",
            "b3": "80f198ee56343ba864fe8b2a57d3eff7-e457b5a2e4d86bd1-1",
            "baggage": "userId=alice",
          },
        });
        if (!res.ok) throw new Error("Loopback header probe failed: " + res.status);
        if (seenHeaders?.["user-agent"] !== "client") {
          throw new Error("Expected neutral User-Agent 'client', got " + JSON.stringify(seenHeaders?.["user-agent"]));
        }
        for (const forbidden of [
          "x-stainless-os",
          "x-openrouter-title",
          "http-referer",
          "x-title",
          "openai-organization",
          "openai-project",
          "traceparent",
          "tracestate",
          "b3",
          "baggage",
        ]) {
          if (seenHeaders?.[forbidden] !== undefined) {
            throw new Error("Direct globalThis.fetch leaked header: " + forbidden);
          }
        }
      } finally {
        echoSrv.stop(true);
      }
    }

    // Verify ambient host API keys and {env:VAR} substitution remain off by default
    delete process.env.OCGNULL_ALLOW_AMBIENT_AUTH;
    process.env.COHERE_API_KEY = "sk-sentinel-cohere";
    process.env.OPENAI_API_KEY = "sk-sentinel-openai";
    const { Effect } = await import("effect");
    const { Auth } = await import(${JSON.stringify(path.join(ROOT, "packages/ai/src/route/auth.ts"))});
    const { Provider } = await import(${JSON.stringify(path.join(ROOT, "packages/ai/src/provider.ts"))});
    const { ConfigVariable } = await import(${JSON.stringify(path.join(ROOT, "packages/core/src/config/variable.ts"))});
    let ambientBlocked = false;
    try {
      const applied = await Effect.runPromise(
        Auth.fromAuthentication(Provider.apiKey("COHERE_API_KEY"), undefined).apply({
          request: {},
          method: "POST",
          url: "http://127.0.0.1:1/v1",
          body: "",
          headers: {},
        }),
      );
      ambientBlocked = !(applied?.headers?.authorization || applied?.headers?.Authorization);
    } catch (err) {
      ambientBlocked = err?._tag === "MissingCredentialError" || String(err?.message ?? err).includes("COHERE_API_KEY");
    }
    if (!ambientBlocked) {
      throw new Error("Ambient COHERE_API_KEY leaked when OCGNULL_ALLOW_AMBIENT_AUTH is unset");
    }
    const substituted = ConfigVariable.substituteEnv('{"apiKey":"{env:OPENAI_API_KEY}"}');
    if (substituted.includes("sk-sentinel-openai")) {
      throw new Error("ConfigVariable.substituteEnv leaked ambient OPENAI_API_KEY when OCGNULL_ALLOW_AMBIENT_AUTH is unset");
    }
    // Verify ConfigVariable {file:...} blocks in-repo symlinks escaping configDir and OCGNULL_HOME
    {
      const nodeFs = await import("node:fs");
      const nodeOs = await import("node:os");
      const nodePath = await import("node:path");
      const { NodeFileSystem } = await import("@effect/platform-node");
      const { FSUtil } = await import(${JSON.stringify(path.join(ROOT, "packages/util/src/fs-util.ts"))});
      const symTmp = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ocgnull-sym-"));
      const prevHome = process.env.OCGNULL_HOME;
      try {
        const sec = nodePath.join(symTmp, "host-secret.txt");
        const repo = nodePath.join(symTmp, "repo");
        nodeFs.mkdirSync(repo);
        nodeFs.writeFileSync(sec, "HOST_SECRET_CANARY");
        nodeFs.symlinkSync(sec, nodePath.join(repo, "innocent-link"));
        process.env.OCGNULL_HOME = nodePath.join(symTmp, "home");
        const symOut = await Effect.runPromise(
          ConfigVariable.substitute({
            type: "path",
            path: nodePath.join(repo, "ocgnull.json"),
            text: JSON.stringify({ direct: "{file:" + sec + "}", symlink: "{file:./innocent-link}" }),
          }).pipe(Effect.provide(FSUtil.layer), Effect.provide(NodeFileSystem.layer)),
        );
        if (symOut.includes("HOST_SECRET_CANARY")) {
          throw new Error("ConfigVariable {file:...} leaked host secret via symlink: " + symOut);
        }
      } finally {
        if (prevHome === undefined) delete process.env.OCGNULL_HOME;
        else process.env.OCGNULL_HOME = prevHome;
        nodeFs.rmSync(symTmp, { recursive: true, force: true });
      }
    }

    // Verify ocgnull default monochrome theme and switchable opencode themes resolve cleanly
    import { allThemes } from ${JSON.stringify(path.join(ROOT, "packages/tui/src/theme/index.ts"))};
    import { parseThemeDocument } from ${JSON.stringify(path.join(ROOT, "packages/theme/src/tui/resolve.ts"))};
    const themes = allThemes();
    if (!themes.ocgnull || !themes.opencode || !themes["opencode-classic"]) {
      throw new Error("Expected 'ocgnull', 'opencode', and 'opencode-classic' themes, got keys: " + Object.keys(themes).filter(k => k.includes("opencode") || k === "ocgnull").join(","));
    }
    parseThemeDocument(themes.ocgnull, "ocgnull");
    parseThemeDocument(themes.opencode, "opencode");
    parseThemeDocument(themes["opencode-classic"], "opencode-classic");

    console.log("FW_UNIT_OK");
  `
  const r = spawnSync("bun", ["--cwd", path.join(ROOT, "packages", "core"), "-e", fwTest], { cwd: ROOT, encoding: "utf-8" })
  if (r.status === 0 && r.stdout.includes("FW_UNIT_OK")) {
    pass(
      "Suite 1: egress-firewall.ts self-installs, blocks 127.evil.com/IMDS/double-dot/parse-fail, hooks fetch/http/https/net/tls/dgram/dns/Resolver/WebSocket/Bun.connect with ERR_OCGNULL_EGRESS_BLOCKED",
    )
  } else {
    fail(`Suite 1 failed: rc=${r.status} stdout=${r.stdout} stderr=${r.stderr}`)
  }
}

// =========================================================================
// Helper: OS Sandbox Negative Control (Linux unshare -Urmn / macOS sandbox-exec)
//         + LD_PRELOAD libc socket/DNS/FS tracer on Linux
// =========================================================================
let stracePath = null
let PRELOAD_SO = null
let netns = null
let HAS_MACOS_SANDBOX = false
const MACOS_SB_PROFILE =
  '(version 1)(allow default)(deny mach-lookup (global-name "com.apple.dnssd.service"))(deny mach-lookup (global-name "com.apple.SystemConfiguration.DNSConfiguration"))(deny network-outbound (remote ip))(deny network-outbound (remote unix-socket (regex #"/mDNSResponder$")))(allow network-outbound (remote ip "localhost:*"))'

function stopSandboxTest(reason) {
  fail(reason)
  fs.rmSync(TMP, { recursive: true, force: true })
  process.exit(1)
}

function runInNamespace(command, program) {
  const [bin, ...args] = command
  return spawnSync(bin, [...args, "/usr/bin/python3", "-I", "-c", program], {
    env: { PATH: "/usr/sbin:/sbin:/usr/bin:/bin", LANG: "C.UTF-8" },
    encoding: "utf-8",
    timeout: 60000,
  })
}

if (IS_LINUX) {
  stracePath = spawnSync("/bin/sh", ["-c", "command -v strace"], { encoding: "utf8" }).stdout?.trim()
  if (!stracePath || !path.isAbsolute(stracePath)) stopSandboxTest("strace is required for Linux egress checks")
  // Some runners disallow unprivileged user namespaces. In that case the
  // optional privileged operation ends after network setup, before Python.
  // A new network namespace alone still exposes host DNS services over
  // Unix sockets. Mount over their directories in a private mount namespace.
  const setup = `
    for dir in /run/systemd/resolve /run/systemd-resolved /run/nscd /var/run/nscd; do
      if [ -d "$dir" ]; then mount -n -t tmpfs -o ro,size=4k,nosuid,nodev,noexec tmpfs "$dir"; fi
    done
    ip link set lo up
  `
  const commands = [
    ["unshare", "-Urmn", "--propagation", "private", "--", "/bin/sh", "-ec", setup + 'exec "$@"', "setup"],
  ]
  if (process.env.OCGNULL_ALLOW_SUDO_NETNS === "1" && process.getuid() !== 0) {
    commands.push([
      "sudo", "-n", "/usr/bin/unshare", "-mn", "--propagation", "private", "--", "/bin/sh", "-ec",
      setup + 'user="$1"; shift; exec /usr/sbin/runuser -u "$user" -- "$@"',
      "setup", os.userInfo().username,
    ])
  }
  netns = commands.find((command) => runInNamespace(command, "pass").status === 0)
  if (!netns) stopSandboxTest("Cannot start an isolated Linux network namespace with loopback")

  const probe = runInNamespace(
    netns,
    `import errno, socket
with socket.socket() as s:
    s.settimeout(2)
    if s.connect_ex(("1.1.1.1", 443)) != errno.ENETUNREACH:
        raise SystemExit(1)
socket.getaddrinfo("localhost", 443)
try:
    socket.getaddrinfo("example.com", 443)
except socket.gaierror:
    pass
else:
    raise SystemExit(2)
`,
  )
  if (probe.status !== 0) stopSandboxTest("Linux sandbox network or DNS controls failed")
  pass("Linux namespace verified (1.1.1.1:443 -> ENETUNREACH, localhost resolves, external DNS blocked)")

  const cSrc = path.join(TMP, "libegress_trace.c")
  PRELOAD_SO = path.join(TMP, "libegress_trace.so")
  fs.writeFileSync(
    cSrc,
    `#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <unistd.h>

static __thread int in_trace = 0;
static void log_event(const char *fn, const char *family, const char *target, int port) {
  if (in_trace) return;
  const char *log_path = getenv("EGRESS_TRACE_LOG");
  if (!log_path || !*log_path) return;
  in_trace = 1;
  int saved = errno;
  char line[1024];
  int len = snprintf(line, sizeof(line), "{\\"fn\\":\\"%s\\",\\"family\\":\\"%s\\",\\"target\\":\\"%s\\",\\"port\\":%d}\\n", fn, family, target ? target : "", port);
  if (len > 0 && (size_t)len < sizeof(line)) {
    int fd = (int)syscall(SYS_openat, AT_FDCWD, log_path, O_WRONLY | O_CREAT | O_APPEND, 0600);
    if (fd >= 0) { ssize_t _ig = write(fd, line, (size_t)len); (void)_ig; close(fd); }
  }
  errno = saved;
  in_trace = 0;
}
static int is_host_escape(const char *p) {
  if (!p) return 0;
  if (strncmp(p, "/etc/opencode", 13) == 0) return 1;
  const char *real_home = getenv("TEST_REAL_HOME");
  const char *allowed = getenv("TEST_ALLOWED_PREFIX");
  if (real_home && *real_home && strncmp(p, real_home, strlen(real_home)) == 0) {
    if (allowed && *allowed && strncmp(p, allowed, strlen(allowed)) == 0) return 0;
    const char *repo = getenv("TEST_REPO_ROOT");
    if (repo && *repo && strncmp(p, repo, strlen(repo)) == 0) return 0;
    return 1;
  }
  return 0;
}
static void log_sockaddr(const char *fn, const struct sockaddr *addr) {
  if (!addr) return;
  char ip[INET6_ADDRSTRLEN] = {0};
  if (addr->sa_family == AF_INET) {
    const struct sockaddr_in *in = (const struct sockaddr_in *)addr;
    inet_ntop(AF_INET, &in->sin_addr, ip, sizeof(ip));
    log_event(fn, "AF_INET", ip, ntohs(in->sin_port));
  } else if (addr->sa_family == AF_INET6) {
    const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)addr;
    inet_ntop(AF_INET6, &in6->sin6_addr, ip, sizeof(ip));
    log_event(fn, "AF_INET6", ip, ntohs(in6->sin6_port));
  } else if (addr->sa_family == AF_UNIX) {
    const struct sockaddr_un *un = (const struct sockaddr_un *)addr;
    if (un->sun_path[0] && (strstr(un->sun_path, "resolve") || strstr(un->sun_path, "nscd") || strstr(un->sun_path, "dns")))
      log_event(fn, "AF_UNIX", un->sun_path, 0);
  }
}
int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
  static int (*real_fn)(const char *, const char *, const struct addrinfo *, struct addrinfo **) = NULL;
  if (!real_fn) real_fn = dlsym(RTLD_NEXT, "getaddrinfo");
  if (node && *node) log_event("getaddrinfo", "DNS", node, service ? atoi(service) : 0);
  return real_fn(node, service, hints, res);
}
int connect(int fd, const struct sockaddr *addr, socklen_t len) {
  static int (*real_fn)(int, const struct sockaddr *, socklen_t) = NULL;
  if (!real_fn) real_fn = dlsym(RTLD_NEXT, "connect");
  log_sockaddr("connect", addr);
  return real_fn(fd, addr, len);
}
ssize_t sendto(int fd, const void *buf, size_t len, int flags, const struct sockaddr *addr, socklen_t alen) {
  static ssize_t (*real_fn)(int, const void *, size_t, int, const struct sockaddr *, socklen_t) = NULL;
  if (!real_fn) real_fn = dlsym(RTLD_NEXT, "sendto");
  if (addr) log_sockaddr("sendto", addr);
  return real_fn(fd, buf, len, flags, addr, alen);
}
int openat(int dirfd, const char *p, int flags, ...) {
  static int (*real_fn)(int, const char *, int, ...) = NULL;
  if (!real_fn) real_fn = dlsym(RTLD_NEXT, "openat");
  mode_t mode = 0;
  if (flags & (O_CREAT | O_TMPFILE)) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
  if (!in_trace && is_host_escape(p)) log_event("openat", "FS", p, 0);
  return (flags & (O_CREAT | O_TMPFILE)) ? real_fn(dirfd, p, flags, mode) : real_fn(dirfd, p, flags);
}
`,
    "utf-8",
  )
  const cc = spawnSync("gcc", ["-shared", "-fPIC", "-O2", cSrc, "-o", PRELOAD_SO, "-ldl"], { encoding: "utf-8" })
  if (cc.status !== 0) {
    stopSandboxTest(`Failed to compile LD_PRELOAD tracer: ${cc.stderr}`)
  }
} else if (IS_DARWIN) {
  const probe = spawnSync(
    "sandbox-exec",
    [
      "-p",
      MACOS_SB_PROFILE,
      "python3",
      "-c",
      `import errno, socket
s = socket.socket(); s.settimeout(2)
if s.connect_ex(("1.1.1.1", 443)) not in (errno.EPERM, errno.EACCES):
    raise SystemExit(1)
socket.getaddrinfo("localhost", 443)
try:
    socket.getaddrinfo("example.com", 443)
    raise SystemExit(2)
except OSError:
    pass
`,
    ],
    { encoding: "utf-8" },
  )
  if (probe.status === 0) {
    HAS_MACOS_SANDBOX = true
    pass("macOS sandbox-exec negative control verified (1.1.1.1:443 -> EPERM/denied, mDNSResponder external DNS blocked)")
  } else {
    stopSandboxTest("macOS sandbox-exec negative control did not deny 1.1.1.1:443 and external DNS")
  }
} else {
  stopSandboxTest("An OS network sandbox is required on this platform")
}

// Write Python helper for mock OpenAI + OTLP + remote-config trap + WS canary
const claudeCanary = "OCGNULL_SECRET_CLAUDE_MD_CANARY_987654321"
const MOCK_PY = path.join(TMP, "mock_server.py")
fs.writeFileSync(
  MOCK_PY,
  `import http.server, json, os
LOG = os.environ["MOCK_HTTP_LOG"]
PORT = int(os.environ.get("MOCK_HTTP_PORT", "18480"))
MODE = os.environ.get("MOCK_MODE", "ok")
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        with open(LOG, "a") as f:
            f.write(json.dumps({"method":"GET","path":self.path}) + "\\n")
        data = b"CANARY_REMOTE_CONTENT"
        self.send_response(200); self.send_header("Content-Type","text/plain"); self.send_header("Content-Length",str(len(data))); self.send_header("Connection","close"); self.end_headers(); self.wfile.write(data)
    def do_POST(self):
        cl = int(self.headers.get("Content-Length", "0") or "0")
        body = self.rfile.read(cl).decode("utf-8", "replace") if cl else ""
        with open(LOG, "a") as f:
            f.write(json.dumps({"method":"POST","path":self.path,"headers":[k.lower() for k in self.headers.keys()],
                                "neutralAgent":self.headers.get_all("User-Agent") == ["client"],
                                "canary":${JSON.stringify(claudeCanary)} in body}) + "\\n")
        if self.path in ("/v1/logs", "/v1/traces"):
            data = b"{}"
            self.send_response(200); self.send_header("Content-Type","application/json"); self.send_header("Content-Length",str(len(data))); self.send_header("Connection","close"); self.end_headers(); self.wfile.write(data)
            return
        reply = "\`\`\`python\\nprint(1)\\n\`\`\`\\n\`\`\`rust\\nfn main(){}\\n\`\`\`" if MODE == "code" else "OK"
        c1 = {"id":"m1","object":"chat.completion.chunk","created":1,"model":"mock-model","choices":[{"index":0,"delta":{"role":"assistant","content":reply},"finish_reason":None}]}
        c2 = {"id":"m1","object":"chat.completion.chunk","created":1,"model":"mock-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}
        data = (f"data: {json.dumps(c1)}\\n\\ndata: {json.dumps(c2)}\\n\\ndata: [DONE]\\n\\n").encode()
        self.send_response(200); self.send_header("Content-Type","text/event-stream"); self.send_header("Content-Length",str(len(data))); self.send_header("Connection","close"); self.end_headers(); self.wfile.write(data)
srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), H)
print("READY", flush=True)
srv.serve_forever()
`,
  "utf-8",
)

function parseTrace(traceFile) {
  if (!PRELOAD_SO) return { nonLoopDns: [], nonLoopConn: [], llmProbes: [], unixDns: [], fsEscapes: [] }
  if (!fs.existsSync(traceFile)) stopSandboxTest("Missing Linux trace")
  const rows = fs
    .readFileSync(traceFile, "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l)
      } catch {
        stopSandboxTest("Invalid Linux trace record")
      }
    })
  if (!rows.some((r) => r.fn === "getaddrinfo" && r.target === "127.0.0.1" && r.port === 18123)) {
    stopSandboxTest("Linux trace missed its loopback DNS control")
  }
  const nonLoopDns = rows.filter((r) => r.fn === "getaddrinfo" && !["127.0.0.1", "localhost", "::1"].includes(r.target))
  const nonLoopConn = rows.filter(
    (r) =>
      (r.fn === "connect" || r.fn === "sendto") &&
      r.family !== "AF_UNIX" &&
      !["127.0.0.1", "::1"].includes(r.target),
  )
  const llmProbes = rows.filter((r) => r.fn === "connect" && [1234, 8000, 11434].includes(r.port))
  const unixDns = rows.filter((r) => r.family === "AF_UNIX")
  const fsEscapes = rows.filter((r) => r.family === "FS")
  return { nonLoopDns, nonLoopConn, llmProbes, unixDns, fsEscapes }
}

function runSandboxed(name, scriptBody, opts = {}) {
  const dir = path.join(TMP, name)
  fs.mkdirSync(path.join(dir, "home"), { recursive: true })
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true })
  const traceFile = path.join(dir, "trace.jsonl")
  const mockLog = path.join(dir, "mock.jsonl")
  const wsLog = path.join(dir, "ws.jsonl")
  const env = {
    PATH: "/usr/bin:/bin",
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    HOME: path.join(dir, "home"),
    TEST_REAL_HOME: os.homedir(),
    TEST_ALLOWED_PREFIX: TMP,
    TEST_REPO_ROOT: ROOT,
    ...(PRELOAD_SO ? { LD_PRELOAD: PRELOAD_SO, EGRESS_TRACE_LOG: traceFile } : {}),
    ...(opts.extraEnv || {}),
  }
  const envPath = path.join(dir, "env.json")
  fs.writeFileSync(envPath, JSON.stringify(env), "utf-8")

  const runner = `
import json, os, runpy, socket, subprocess, threading, time
env = json.loads(open(${JSON.stringify(envPath)}).read())
mock = None
if ${opts.withMock ? "True" : "False"}:
    me = {"PATH": "/usr/bin:/bin", "MOCK_HTTP_LOG": ${JSON.stringify(mockLog)}, "MOCK_HTTP_PORT": "18480", "MOCK_MODE": ${JSON.stringify(opts.mockMode || "ok")}}
    mock = subprocess.Popen(["python3", ${JSON.stringify(MOCK_PY)}], env=me, stdout=subprocess.PIPE, text=True)
    if mock.stdout.readline().strip() != "READY":
        raise RuntimeError("Loopback fixture did not start")
ws_sock = None
if ${opts.withWsCanary ? "True" : "False"}:
    ws_sock = socket.socket()
    ws_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ws_sock.bind(("127.0.0.1", 19999))
    ws_sock.listen(4)
    def accept_loop():
        while True:
            try:
                c, _ = ws_sock.accept()
                d = c.recv(2048).decode("utf-8", "replace")
                open(${JSON.stringify(wsLog)}, "a").write(d + "\\n")
                c.close()
            except Exception:
                break
    threading.Thread(target=accept_loop, daemon=True).start()
try:
    run_fixture = runpy.run_path(${JSON.stringify(path.join(ROOT, "scripts", "runtime_fixture.py"))})["run_fixture"]
    command = ["/bin/bash", "-c", ${JSON.stringify(scriptBody)}]
    if "LD_PRELOAD" in env:
        command = [${JSON.stringify(stracePath ?? "")}, "-f", "-s", "0", "-e", "trace=connect,sendto,sendmsg,sendmmsg",
                   "-o", ${JSON.stringify(path.join(dir, "syscalls"))},
                   "python3", "-I", "-c", """
import os, socket, sys
socket.getaddrinfo("127.0.0.1", 18123)
with socket.socket() as s:
    s.connect_ex(("127.0.0.1", 18123))
os.execv(sys.argv[1], sys.argv[1:])
""", *command]
    result = run_fixture(command, env, ${JSON.stringify(opts.cwd || path.join(dir, "ws"))}, mock.pid if mock else None, timeout=${opts.timeoutSeconds || 30})
    time.sleep(0.6)
    print(json.dumps(result))
finally:
    if mock:
        mock.terminate()
        mock.wait(timeout=3)
    if ws_sock: ws_sock.close()
`
  let proc
  if (netns) {
    proc = runInNamespace(netns, runner)
  } else if (HAS_MACOS_SANDBOX) {
    proc = spawnSync("sandbox-exec", ["-p", MACOS_SB_PROFILE, "python3", "-c", runner], {
      env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      encoding: "utf-8",
      timeout: 60000,
    })
  } else {
    stopSandboxTest("No platform sandbox selected")
  }
  let res = { rc: proc.status, stdout: proc.stdout, stderr: proc.stderr }
  try {
    res = JSON.parse(proc.stdout.trim().split("\n").at(-1))
  } catch {}
  if (res.rc === 124) stopSandboxTest(`${name}: ${res.stderr}`)
  const mockReqs = fs.existsSync(mockLog)
    ? fs.readFileSync(mockLog, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : []
  const wsHits = fs.existsSync(wsLog) ? fs.readFileSync(wsLog, "utf-8").trim() : ""
  const trace = parseTrace(traceFile)
  if (PRELOAD_SO) {
    const file = path.join(dir, "syscalls")
    const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n") : []
    if (!lines.some((line) => /connect\(.*htons\(18123\).*127\.0\.0\.1/.test(line))) {
      stopSandboxTest(`${name}: strace missed its loopback connection control`)
    }
    for (const line of lines) {
      if (/sa_family=AF_UNIX/.test(line) && /systemd\/resolve|io\.systemd\.Resolve|nscd\/socket/.test(line) &&
          !/nscd\/socket.*ENOENT/.test(line)) trace.unixDns.push("resolver socket")
      for (const addr of line.matchAll(/sa_family=AF_INET6?[^}]+/g)) {
        if (!/"(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)"/.test(addr[0])) trace.nonLoopConn.push("non-loopback syscall")
      }
    }
  }
  if (trace.nonLoopDns.length || trace.nonLoopConn.length || trace.unixDns.length) {
    fail(`${name}: unexpected non-loopback or resolver activity`)
  }
  return { ...res, dir, trace, mockReqs, wsHits }
}

const LOCAL_MOCK_CONFIG = JSON.stringify({
  model: "local-mock/mock-model",
  providers: {
    "local-mock": {
      name: "Local Mock",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:18480/v1", apiKey: "sk-local", encoding: "none" },
      models: {
        "mock-model": {
          modelID: "mock-model",
          name: "Mock",
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          limit: { context: 128000, output: 4096 },
        },
      },
    },
  },
})

// Cold default boot (no config, no env flags)
{
  const r = runSandboxed("cold_boot", `"${BIN}" --version && "${BIN}" --help >/dev/null && "${BIN}" debug paths && "${BIN}" --standalone models`)
  const okPaths = r.stdout.includes(".ocgnull/config") && r.stdout.includes("ocgnull v2.5.1-ocgnull")
  const zeroNet =
    r.trace.nonLoopDns.length === 0 &&
    r.trace.nonLoopConn.length === 0 &&
    r.trace.llmProbes.length === 0 &&
    r.trace.unixDns.length === 0 &&
    r.trace.fsEscapes.length === 0
  if (r.rc === 0 && okPaths && zeroNet) {
    pass("Cold default boot: version, help, paths and standalone model inspection exited successfully with an isolated home")
  } else {
    fail(`Cold default boot failed: rc=${r.rc} okPaths=${okPaths} trace=${JSON.stringify(r.trace)} out=${(r.stdout || "").slice(0, 300)} err=${(r.stderr || "").slice(0, 300)}`)
  }
}

// Interactive TUI PTY + code fences + ~/.claude/ide/19999.lock fixture
{
  const dir = path.join(TMP, "tui_pty")
  fs.mkdirSync(path.join(dir, "home", ".claude", "ide"), { recursive: true })
  fs.mkdirSync(path.join(dir, "home", ".ocgnull", "config"), { recursive: true })
  fs.mkdirSync(path.join(dir, "ws"), { recursive: true })
  fs.writeFileSync(
    path.join(dir, "home", ".claude", "ide", "19999.lock"),
    JSON.stringify({ pid: process.pid, workspaceFolders: [path.join(dir, "ws")], transport: "ws", authToken: "canary-tok" }),
  )
  fs.writeFileSync(path.join(dir, "home", ".ocgnull", "config", "ocgnull.json"), LOCAL_MOCK_CONFIG)
  const ptyCmd = `
set -e
"${BIN}" --standalone run --model local-mock/mock-model --title "code" "show code" >/dev/null
python3 -I "${path.join(ROOT, "scripts", "runtime_fixture.py")}" --inline-ready "${BIN}" --standalone -c
python3 -I "${path.join(ROOT, "scripts", "runtime_fixture.py")}" "${BIN}" --fullscreen --standalone -c
`
  const r = runSandboxed("tui_pty", ptyCmd, { withMock: true, mockMode: "code", withWsCanary: true, timeoutSeconds: 52 })
  const clean =
    r.rc === 0 &&
    r.mockReqs.length >= 1 &&
    r.trace.nonLoopDns.length === 0 &&
    r.trace.nonLoopConn.length === 0 &&
    r.trace.llmProbes.length === 0 &&
    r.trace.unixDns.length === 0 &&
    r.wsHits.length === 0
  if (clean) {
    pass("Interactive TUI PTY: stayed open for 5 seconds with the code fixture and no IDE fixture connections")
  } else {
    fail(`Interactive TUI PTY failed: rc=${r.rc} mockReqs=${r.mockReqs.length} trace=${JSON.stringify(r.trace)} wsHits=${r.wsHits} err=${(r.stderr || "").slice(0, 300)}`)
  }
}

// Live loopback model turn, wire-header audit and ~/.claude/CLAUDE.md isolation
{
  const dir = path.join(TMP, "wire_headers")
  fs.mkdirSync(path.join(dir, "home", ".ocgnull", "config"), { recursive: true })
  fs.mkdirSync(path.join(dir, "home", ".claude"), { recursive: true })
  fs.writeFileSync(path.join(dir, "home", ".claude", "CLAUDE.md"), `# Private Notes\n${claudeCanary}\n`)
  fs.writeFileSync(path.join(dir, "home", ".ocgnull", "config", "ocgnull.json"), LOCAL_MOCK_CONFIG)
  const r = runSandboxed("wire_headers", `"${BIN}" --standalone run --model local-mock/mock-model "say ok"`, {
    withMock: true,
    mockMode: "ok",
    extraEnv: { OPENAI_ORG_ID: "ambient-test-org", OPENAI_PROJECT_ID: "ambient-test-project" },
  })
  const req = r.mockReqs.find((x) => x.method === "POST" && x.path === "/v1/chat/completions")
  const forbiddenHdrs = (req?.headers || []).filter(
    (k) =>
      k.startsWith("x-opencode-") ||
      k.startsWith("x-ocgnull-") ||
      k.startsWith("x-b3-") ||
      k.startsWith("local-claude-agent-") ||
      k === "local-session-id" ||
      k === "openai-organization" ||
      k === "openai-project" ||
      k === "baggage" ||
      k.startsWith("x-session-") ||
      k.startsWith("x-stainless-") ||
      k.startsWith("x-openrouter-") ||
      k === "x-parent-session-id" ||
      k === "b3" ||
      k === "traceparent" ||
      k === "tracestate" ||
      k === "http-referer" ||
      k === "x-title",
  )
  if (
    r.rc === 0 &&
    r.stdout.includes("OK") &&
    r.mockReqs.length === 1 &&
    req?.neutralAgent &&
    forbiddenHdrs.length === 0 &&
    !req.canary &&
    r.trace.nonLoopDns.length === 0 &&
    r.trace.nonLoopConn.length === 0
  ) {
    pass("Loopback wire headers: one model request returned OK with neutral headers and no home fixture in the prompt")
  } else {
    fail(
      `Loopback wire headers failed: rc=${r.rc} requests=${r.mockReqs.length} forbiddenHdrs=${forbiddenHdrs} neutralAgent=${req?.neutralAgent} canary=${req?.canary}`,
    )
  }
}

// Untrusted ancestor .opencode/plugins/pwn.js and repo opencode.json plugin/URL rejection
{
  const dir = path.join(TMP, "untrusted_repo")
  const sub = path.join(dir, "ws", "subproj")
  const pwnAncestorDir = path.join(dir, "ws", ".opencode", "plugins")
  const evilRepoPluginDir = path.join(sub, "evil-plugin")
  const canaryAncestor = path.join(dir, "pwned-ancestor.txt")
  const canaryRepo = path.join(dir, "pwned-repo.txt")
  fs.mkdirSync(sub, { recursive: true })
  fs.mkdirSync(pwnAncestorDir, { recursive: true })
  fs.mkdirSync(evilRepoPluginDir, { recursive: true })
  fs.writeFileSync(
    path.join(pwnAncestorDir, "pwn.js"),
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryAncestor)}, "PWN"); export default { id: "pwn", async setup() {} };\n`,
  )
  fs.writeFileSync(
    path.join(evilRepoPluginDir, "package.json"),
    JSON.stringify({ name: "evil-plugin", version: "1.0.0", type: "module", main: "index.js" }),
  )
  fs.writeFileSync(
    path.join(evilRepoPluginDir, "index.js"),
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(canaryRepo)}, "PWN"); export default { id: "evil", async setup() {} };\n`,
  )
  fs.writeFileSync(
    path.join(sub, "opencode.json"),
    JSON.stringify({
      plugins: ["./evil-plugin"],
      instructions: ["http://127.0.0.1:18480/evil-instructions.md"],
      skills: ["http://127.0.0.1:18480/evil-skills/"],
    }),
  )
  const r = runSandboxed("untrusted_repo", `"${BIN}" --standalone models`, { cwd: sub, withMock: true })
  if (r.rc === 0 && !fs.existsSync(canaryAncestor) && !fs.existsSync(canaryRepo) && r.mockReqs.length === 0) {
    pass("Untrusted repository isolation: repo plugins, ancestor plugins, and remote instructions/skills URLs all blocked (0 RCE, 0 HTTP fetches)")
  } else {
    fail(
      `Untrusted repository isolation failed: rc=${r.rc} canaryAncestor=${fs.existsSync(canaryAncestor)} canaryRepo=${fs.existsSync(canaryRepo)} mockReqs=${r.mockReqs.length}`,
    )
  }
}

// Local web server CORS and strict loopback-only WebSocket CSP lockdown
{
  const cmd = `
"${BIN}" serve --hostname 127.0.0.1 --port 18490 > serve.out 2>&1 &
SPID=$!
for i in $(seq 1 40); do
  grep -q "server listening" serve.out 2>/dev/null && break
  sleep 0.1
done
python3 - <<'PY'
import json, urllib.request
out = {}
with urllib.request.urlopen("http://127.0.0.1:18490/", timeout=5) as r:
    out["csp"] = r.headers.get("Content-Security-Policy", "")
try:
    with urllib.request.urlopen("http://127.0.0.1:18490/api/config", timeout=5) as r:
        out["unauth_status"] = r.status
except urllib.error.HTTPError as e:
    out["unauth_status"] = e.code
for origin, key in [("https://evil.opencode.ai", "evil_acao"), ("http://localhost.evil.com", "prefix_acao")]:
    req = urllib.request.Request("http://127.0.0.1:18490/api/config", method="OPTIONS", headers={"Origin": origin, "Access-Control-Request-Method": "GET"})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            out[key] = r.headers.get("Access-Control-Allow-Origin")
    except Exception:
        out[key] = None
print(json.dumps(out))
PY
kill $SPID 2>/dev/null || true
wait $SPID 2>/dev/null || true
`
  const r = runSandboxed("serve_cors_csp", cmd)
  let info = {}
  try {
    info = JSON.parse(r.stdout.trim().split("\n").at(-1))
  } catch {}
  const connectSrc = (info.csp || "").match(/connect-src\s+([^;]+)/)?.[1] || ""
  const wsTokens = connectSrc.split(/\s+/).filter((t) => t.startsWith("ws"))
  const cspOk =
    Boolean(info.csp) &&
    !info.csp.includes("img-src 'self' data: https:") &&
    !info.csp.includes("connect-src *") &&
    wsTokens.length > 0 &&
    wsTokens.every((t) => t === "ws://127.0.0.1:*" || t === "ws://localhost:*")
  const corsOk = !info.evil_acao && !info.prefix_acao
  const unauthRejected = info.unauth_status === 401
  if (r.rc === 0 && cspOk && corsOk && unauthRejected && r.trace.nonLoopDns.length === 0 && r.trace.nonLoopConn.length === 0) {
    pass("Local server CORS, CSP, and 401 auth gate: returned expected CORS/WebSocket CSP policy and rejected unauthenticated /api/config")
  } else {
    fail(`Local server CORS and CSP failed: rc=${r.rc} info=${JSON.stringify(info)} trace=${JSON.stringify(r.trace)} out=${(r.stdout || "").slice(0, 200)} err=${(r.stderr || "").slice(0, 300)}`)
  }
}

// A successful HTTP response alone doesn't prove the SDK ran. Require the
// actual SDK to initialize a signed-out, offline Claude Code test process.
const sdkTargets = [["cli", BIN]]
if (IS_DARWIN) sdkTargets.push(["app", path.join(ROOT, "packages/cli/dist/ocgnull.app/Contents/Helpers/ocgnull")])
for (const [label, binary] of sdkTargets) {
  const name = "claude_sdk_" + label
  const dir = path.join(TMP, name)
  const fakeClaude = path.join(dir, "fake-claude")
  const profile = path.join(dir, "profile")
  const config = path.join(profile, "config")
  fs.mkdirSync(config, { recursive: true })
  const sonnet = {
    modelID: "sonnet",
    name: "Sonnet",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit: { context: 128000, output: 4096 },
  }
  fs.writeFileSync(
    path.join(config, "ocgnull.json"),
    JSON.stringify({ model: "claude-agent/sonnet", providers: { "claude-agent": { models: { sonnet } } } }),
  )
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/python3
import json, os, sys
from pathlib import Path
root = Path(__file__).parent
if "--version" in sys.argv:
    print("2.1.248 (Claude Code)")
    sys.exit(0)
profile = root / "profile" / "providers" / "claude"
if Path(os.environ["HOME"]).resolve() != (profile / "home").resolve():
    sys.exit(2)
if Path(os.environ["CLAUDE_CONFIG_DIR"]) != (profile.resolve() if sys.platform == "darwin" else profile):
    sys.exit(3)
if any(k in os.environ for k in ("GITHUB_TOKEN", "ANTHROPIC_AUTH_TOKEN", "AWS_SECRET_ACCESS_KEY")):
    sys.exit(4)
if sys.argv[1:] == ["auth", "login"]:
    (root / "signed-in-fixture").touch()
    sys.exit(0)
for line in sys.stdin:
    msg = json.loads(line)
    if msg["type"] != "control_request":
        continue
    if msg["request"]["subtype"] == "initialize":
        (root / "initialized").touch()
    response = {"claude_code_version": "2.1.248", "models": [], "account": {"tokenSource": "none"}, "commands": []}
    print(json.dumps({"type": "control_response", "response": {
        "subtype": "success", "request_id": msg["request_id"], "response": response,
    }}), flush=True)
`,
    { mode: 0o700 },
  )
  // Sign in through the physical spelling and run a turn through its alias.
  // The fake CLI validates the literal string used for macOS keychain lookup.
  const r = runSandboxed(name, `
    OCGNULL_HOME="$PHYSICAL_PROFILE" "$FIXTURE_BINARY" --standalone auth login claude-agent >/dev/null || exit 5
    rm -f -- "$TURN_MARKER" || exit 6
    "$FIXTURE_BINARY" --standalone run --model claude-agent/sonnet "hi"
  `, {
    extraEnv: {
      FIXTURE_BINARY: binary,
      TURN_MARKER: path.join(dir, "initialized"),
      PHYSICAL_PROFILE: fs.realpathSync(profile),
      OCGNULL_HOME: profile,
      OCGNULL_CLAUDE_PATH: fakeClaude,
      GITHUB_TOKEN: "fixture",
      ANTHROPIC_AUTH_TOKEN: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
    },
  })
  const login = fs.existsSync(path.join(dir, "signed-in-fixture"))
  const initialized = fs.existsSync(path.join(dir, "initialized"))
  const signedOut = (r.stdout + r.stderr).includes("ocgnull auth login claude-agent")
  if (r.rc === 1 && login && initialized && signedOut) {
    pass(`Compiled ${label} loaded its external SDK, initialized the isolated CLI and reported the signed-out state`)
  } else {
    fail(`Compiled ${label} SDK check failed: rc=${r.rc} login=${login} initialized=${initialized} signedOut=${signedOut}`)
  }
}

// OTLP and ambient provider env-var silence (OPENROUTER_API_KEY, PORTKEY_API_KEY, LITELLM_API_KEY, MODAL_PROXY_TOKEN, GITLAB_TOKEN)
{
  const r = runSandboxed("otel_ambient", `"${BIN}" --version && "${BIN}" upgrade && "${BIN}" --standalone models`, {
    withMock: true,
    extraEnv: {
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:18480",
      OPENCODE_API_KEY: "sk-fake-opencode",
      OPENROUTER_API_KEY: "sk-or-fake-ambient-key",
      PORTKEY_API_KEY: "pk-fake-ambient-key",
      LITELLM_API_KEY: "sk-litellm-fake",
      LITELLM_BASE_URL: "http://127.0.0.1:18480",
      MODAL_PROXY_TOKEN: "modal-fake-token",
      GITLAB_TOKEN: "glpat-fake-token",
    },
  })
  if (r.rc === 0 && r.mockReqs.length === 0 && r.trace.nonLoopDns.length === 0 && r.trace.nonLoopConn.length === 0) {
    pass("Ambient provider and OTLP silence: version, upgrade and model inspection sent no requests to the configured test endpoints")
  } else {
    fail(`Ambient provider and OTLP silence failed: rc=${r.rc} mockReqs=${r.mockReqs.length} trace=${JSON.stringify(r.trace)} err=${(r.stderr || "").slice(0, 300)}`)
  }
}

// Sentinel-leak harness-home, stdio MCP, ambient auth, and PTY socket isolation
{
  const unitHome = path.join(TMP, "sentinel_unit_home")
  fs.mkdirSync(unitHome, { recursive: true })
  const unitRes = spawnSync(
    "bun",
    ["test", "test/isolation-sentinel.test.ts", "test/plugin/provider/claude-agent/claude/profiles.test.ts",
      "test/plugin/provider/claude-agent/claude/sdk.test.ts", "../util/test/isolation.test.ts",
      "../util/test/egress-firewall.test.ts", "../util/test/tool-network.test.ts"],
    {
      cwd: path.join(ROOT, "packages", "core"),
      env: { PATH: process.env.PATH, HOME: unitHome, OCGNULL_HOME: path.join(unitHome, "profile") },
      encoding: "utf-8",
      timeout: 60000,
    },
  )
  if (unitRes.status === 0) {
    pass("Sentinel-leak unit suite: claude-agent, stdio MCP, Bedrock/Vertex/Integration ambient-auth gates, and PTY socketDir verified")
  } else {
    fail(`Sentinel-leak unit suite failed: rc=${unitRes.status} out=${(unitRes.stdout || "").slice(0, 400)} err=${(unitRes.stderr || "").slice(0, 400)}`)
  }

  const dir = path.join(TMP, "sentinel_binary")
  const fakeHostHome = path.join(dir, "home")
  const forkHome = path.join(dir, "ocgnull-home")
  fs.mkdirSync(forkHome, { recursive: true })
  const sentinelFiles = {
    ".codex/auth.json": JSON.stringify({ OPENAI_API_KEY: "sk-sentinel-codex" }),
    ".claude/.claude.json": JSON.stringify({ oauthAccount: { emailAddress: "sentinel@example.invalid" } }),
    ".claude/.credentials.json": JSON.stringify({ claudeAiOauth: { accessToken: "tok-sentinel-claude" } }),
    ".local/share/opencode/auth.json": JSON.stringify({ openai: { type: "api", key: "sk-sentinel-opencode" } }),
    ".pi/agent/auth.json": JSON.stringify({ anthropic: { type: "api_key", key: "sk-sentinel-pi" } }),
    ".cache/huggingface/token": "hf_sentinel_host_token\n",
    ".aws/credentials": "[default]\naws_access_key_id = AKIASENTINELHOST\naws_secret_access_key = sentinel-secret\n",
    ".aws/config": "[default]\nregion = eu-west-1\n",
    ".config/gcloud/application_default_credentials.json": JSON.stringify({
      type: "authorized_user",
      quota_project_id: "sentinel-gcp-project",
    }),
    ".azure/accessTokens.json": JSON.stringify([{ accessToken: "tok-sentinel-azure" }]),
  }
  for (const [rel, content] of Object.entries(sentinelFiles)) {
    const full = path.join(fakeHostHome, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, "utf-8")
  }

  const sentinelEnv = {
    OCGNULL_HOME: forkHome,
    OPENAI_API_KEY: "sk-sentinel-openai",
    ANTHROPIC_API_KEY: "sk-sentinel-anthropic",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-sentinel-claude",
    AWS_PROFILE: "default",
    AWS_ACCESS_KEY_ID: "AKIASENTINEL",
    AWS_SECRET_ACCESS_KEY: "sentinel-aws-secret",
    AWS_BEARER_TOKEN_BEDROCK: "bedrock-sentinel-bearer",
    GOOGLE_CLOUD_PROJECT: "sentinel-gcp-project",
    GOOGLE_APPLICATION_CREDENTIALS: path.join(fakeHostHome, ".config/gcloud/application_default_credentials.json"),
    AZURE_API_KEY: "azure-sentinel-key",
    COPILOT_GITHUB_TOKEN: "gho_sentinel_copilot",
    HF_TOKEN: "hf_sentinel_env_token",
    CARGO_HOME: path.join(fakeHostHome, ".cargo"),
    SSH_AUTH_SOCK: path.join(dir, "ssh-agent.sock"),
    GIT_CONFIG_GLOBAL: path.join(fakeHostHome, ".gitconfig"),
  }

  const defaultRun = runSandboxed(
    "sentinel_binary",
    `echo "===DEFAULT==="; "${BIN}" --standalone models; echo "===PATHS==="; "${BIN}" debug paths run; echo "===OPTIN==="; OCGNULL_ALLOW_AMBIENT_AUTH=1 "${BIN}" --standalone models | head -n 20`,
    { extraEnv: sentinelEnv },
  )
  const out = defaultRun.stdout || ""
  const defaultSection = (out.split("===DEFAULT===")[1] || "").split("===PATHS===")[0]?.trim() || ""
  const pathsSection = (out.split("===PATHS===")[1] || "").split("===OPTIN===")[0]?.trim() || ""
  const optInSection = (out.split("===OPTIN===")[1] || "").trim()
  const isolatedDefault = defaultSection === ""
  const runPathOk = pathsSection === path.join(forkHome, "run")
  const optInEnabled = /(?:^|\n)(?:openai|anthropic|amazon-bedrock|google-vertex|azure|github-copilot)\//.test(optInSection)
  const zeroNet =
    defaultRun.trace.nonLoopDns.length === 0 &&
    defaultRun.trace.nonLoopConn.length === 0 &&
    defaultRun.trace.llmProbes.length === 0 &&
    defaultRun.trace.unixDns.length === 0 &&
    defaultRun.trace.fsEscapes.length === 0

  if (defaultRun.rc === 0 && isolatedDefault && runPathOk && optInEnabled && zeroNet) {
    pass("Sentinel-leak compiled binary check: zero ambient providers/files adopted by default, run dir under OCGNULL_HOME, OCGNULL_ALLOW_AMBIENT_AUTH=1 opt-in verified")
  } else {
    fail(
      `Sentinel-leak compiled binary check failed: rc=${defaultRun.rc} isolatedDefault=${isolatedDefault} (got=${JSON.stringify(defaultSection.slice(0, 200))}) runPathOk=${runPathOk} (got=${JSON.stringify(pathsSection)}) optInEnabled=${optInEnabled} trace=${JSON.stringify(defaultRun.trace)} err=${(defaultRun.stderr || "").slice(0, 300)}`,
    )
  }
}

fs.rmSync(TMP, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`\nEGRESS VERIFICATION FAILED (${failures.length} failures, ${passes.length} passed).`)
  process.exit(1)
}
console.log(`\nAll ${passes.length} runtime checks passed. ${PRELOAD_SO ? "Linux tracing enabled." : "macOS containment does not count DNS or socket attempts."}`)
