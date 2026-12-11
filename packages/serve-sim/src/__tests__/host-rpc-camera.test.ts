import { describe, expect, test } from "bun:test";
import { createHostRpcHandler, serveSimArgv, type RunResult } from "../host-rpc";
import { shellJoin } from "../shell-quote";

// The Camera tool drives the host camera helper through `serve-sim camera …`
// host RPCs. exec-attack.test.ts pins what is refused; this pins what the
// accepted calls run: the exact CLI argv per source (the CLI's own camera
// parser reads these positionally, so a reordered flag silently picks the
// wrong source or device), the node/bun/binary launcher, and that nothing
// runs for an unknown device or a bad parameter.

const UDID = "11111111-2222-3333-4444-555555555555";
const BUNDLE = "com.acme.MyApp";
const IMAGE = "/tmp/serve-sim-camsrc-0123abcd-0123-4567-89ab-0123456789ab.png";
const VIDEO = "/tmp/serve-sim-camsrc-0123abcd-0123-4567-89ab-0123456789ab.mov";

function handler(opts: { known?: boolean; bin?: string; result?: RunResult } = {}) {
  const calls: Array<[string, string[]]> = [];
  const deviceChecks: string[] = [];
  const logged: string[] = [];
  const rpc = createHostRpcHandler({
    serveSimBin: opts.bin ?? "/opt/serve-sim/bin/serve-sim",
    isKnownDevice: async (udid) => {
      deviceChecks.push(udid);
      return opts.known ?? true;
    },
    run: async (file, args): Promise<RunResult> => {
      calls.push([file, args]);
      return opts.result ?? { stdout: "{}", stderr: "", exitCode: 0 };
    },
    onCommandResult: (command) => { logged.push(command); },
  });
  return { rpc, calls, deviceChecks, logged };
}

const BIN = "/opt/serve-sim/bin/serve-sim";

describe("cameraInject", () => {
  test("placeholder injects with the device and mirror, no source flag", async () => {
    const { rpc, calls } = handler();
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "placeholder", mirror: "off" } });
    expect(calls).toEqual([[BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--mirror", "off"]]]);
  });

  test("image and video both pass the staged upload with --file", async () => {
    const { rpc, calls } = handler();
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "image", filePath: IMAGE, mirror: "on" } });
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "video", filePath: VIDEO, mirror: "off" } });
    expect(calls).toEqual([
      [BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--file", IMAGE, "--mirror", "on"]],
      [BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--file", VIDEO, "--mirror", "off"]],
    ]);
  });

  test("a named webcam follows --webcam; the default webcam leaves --webcam bare before --mirror", async () => {
    const { rpc, calls } = handler();
    await rpc({
      method: "cameraInject",
      params: { udid: UDID, bundleId: BUNDLE, source: "webcam", webcamId: "MacBook Pro Camera", mirror: "on" },
    });
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "webcam", mirror: "on" } });
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "webcam", webcamId: "", mirror: "off" } });
    expect(calls).toEqual([
      [BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--webcam", "MacBook Pro Camera", "--mirror", "on"]],
      // The CLI only takes the next argv as the webcam name when it isn't a
      // flag, so a bare --webcam must be followed by a flag (or nothing).
      [BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--webcam", "--mirror", "on"]],
      [BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--webcam", "--mirror", "off"]],
    ]);
  });

  test("a file from another upload kind is refused for image/video, and a file is ignored for placeholder", async () => {
    const { rpc, calls } = handler();
    const upload = "/tmp/serve-sim-upload-0123abcd-0123-4567-89ab-0123456789ab.png";
    await expect(rpc({
      method: "cameraInject",
      params: { udid: UDID, bundleId: BUNDLE, source: "image", filePath: upload, mirror: "on" },
    })).rejects.toThrow("invalid filePath");
    await expect(rpc({
      method: "cameraInject",
      params: { udid: UDID, bundleId: BUNDLE, source: "video", mirror: "on" },
    })).rejects.toThrow("invalid filePath");
    expect(calls).toEqual([]);
    await rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "placeholder", filePath: IMAGE, mirror: "on" } });
    expect(calls).toEqual([[BIN, ["camera", BUNDLE, "-d", UDID, "--quiet", "--mirror", "on"]]]);
  });

  test("the CLI's result comes back to the page unchanged and is logged as the argv it ran", async () => {
    const result = { stdout: "", stderr: "Failed to obtain camera dylib", exitCode: 1 };
    const { rpc, logged } = handler({ result });
    const out = await rpc({
      method: "cameraInject",
      params: { udid: UDID, bundleId: BUNDLE, source: "webcam", webcamId: "MacBook Pro Camera", mirror: "on" },
    });
    expect(out).toEqual(result);
    expect(logged).toEqual([
      shellJoin([BIN, "camera", BUNDLE, "-d", UDID, "--quiet", "--webcam", "MacBook Pro Camera", "--mirror", "on"]),
    ]);
  });
});

describe("cameraSwitch / cameraMirror / cameraStop", () => {
  test("switch maps image and video to the CLI's `file` source with the path after it", async () => {
    const { rpc, calls } = handler();
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "image", filePath: IMAGE } });
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "video", filePath: VIDEO } });
    expect(calls).toEqual([
      [BIN, ["camera", "switch", "file", IMAGE, "-d", UDID, "--quiet"]],
      [BIN, ["camera", "switch", "file", VIDEO, "-d", UDID, "--quiet"]],
    ]);
  });

  test("switch to placeholder or webcam passes the source (and a webcam name) positionally", async () => {
    const { rpc, calls } = handler();
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "placeholder" } });
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "webcam" } });
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "webcam", webcamId: "FaceTime HD Camera" } });
    // A placeholder switch never carries a stray file argument.
    await rpc({ method: "cameraSwitch", params: { udid: UDID, source: "placeholder", filePath: IMAGE } });
    expect(calls).toEqual([
      [BIN, ["camera", "switch", "placeholder", "-d", UDID, "--quiet"]],
      [BIN, ["camera", "switch", "webcam", "-d", UDID, "--quiet"]],
      [BIN, ["camera", "switch", "webcam", "FaceTime HD Camera", "-d", UDID, "--quiet"]],
      [BIN, ["camera", "switch", "placeholder", "-d", UDID, "--quiet"]],
    ]);
  });

  test("mirror and stop target the device", async () => {
    const { rpc, calls } = handler();
    await rpc({ method: "cameraMirror", params: { udid: UDID, mirror: "on" } });
    await rpc({ method: "cameraStop", params: { udid: UDID } });
    expect(calls).toEqual([
      [BIN, ["camera", "mirror", "on", "-d", UDID, "--quiet"]],
      [BIN, ["camera", "--stop-webcam", "-d", UDID]],
    ]);
  });
});

describe("camera RPC gating", () => {
  test("an unknown or not-booted device runs nothing for any camera action", async () => {
    const { rpc, calls, deviceChecks } = handler({ known: false });
    const actions = [
      { method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "placeholder", mirror: "on" } },
      { method: "cameraSwitch", params: { udid: UDID, source: "webcam" } },
      { method: "cameraMirror", params: { udid: UDID, mirror: "off" } },
      { method: "cameraStop", params: { udid: UDID } },
    ];
    for (const action of actions) {
      await expect(rpc(action)).rejects.toThrow(`unknown or not booted device: ${UDID}`);
    }
    expect(deviceChecks).toEqual([UDID, UDID, UDID, UDID]);
    expect(calls).toEqual([]);
  });

  test("bad parameters are refused before the device is even looked up", async () => {
    const { rpc, calls, deviceChecks } = handler();
    await expect(rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "placeholder" } }))
      .rejects.toThrow("invalid mirror");
    await expect(rpc({ method: "cameraInject", params: { udid: UDID, bundleId: BUNDLE, source: "file", mirror: "on" } }))
      .rejects.toThrow("invalid source");
    await expect(rpc({ method: "cameraMirror", params: { udid: UDID, mirror: "auto" } }))
      .rejects.toThrow("invalid mirror");
    await expect(rpc({ method: "cameraStop", params: { udid: "booted" } })).rejects.toThrow("invalid udid");
    expect(deviceChecks).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("serveSimArgv", () => {
  test("script entries run under their runtime; a compiled binary runs directly", async () => {
    expect(serveSimArgv("/repo/src/index.ts", ["camera", "--list-webcams"])).toEqual(["bun", ["/repo/src/index.ts", "camera", "--list-webcams"]]);
    expect(serveSimArgv("/pkg/dist/serve-sim.js", ["camera", "--list-webcams"])).toEqual(["node", ["/pkg/dist/serve-sim.js", "camera", "--list-webcams"]]);
    expect(serveSimArgv("/pkg/dist/serve-sim", ["camera", "--list-webcams"])).toEqual(["/pkg/dist/serve-sim", ["camera", "--list-webcams"]]);

    const { rpc, calls } = handler({ bin: "/pkg/dist/serve-sim.js" });
    await rpc({ method: "cameraStop", params: { udid: UDID } });
    expect(calls).toEqual([["node", ["/pkg/dist/serve-sim.js", "camera", "--stop-webcam", "-d", UDID]]]);
  });
});
