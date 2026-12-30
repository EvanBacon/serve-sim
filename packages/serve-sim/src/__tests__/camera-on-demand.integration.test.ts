import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "crypto";
import { existsSync, readFileSync, statSync } from "fs";
import { join } from "path";
import {
  CAMERA_STATE_DIR,
  cameraHelperSocketFile,
  readCameraStatus,
  sendCameraHelperCommand,
} from "../camera-helper";
import { spawnCameraHelper, stopExistingHelper } from "../camera-helper-process";

const HELPER_PATH = join(import.meta.dir, "../../dist/simcam/serve-sim-camera-helper");
const CONTROL_BYTES = 64 + 4 + 4 + 4 * 4;
const DEMAND_SEQ_OFFSET = 52;

function helperReady(): boolean {
  try {
    return statSync(HELPER_PATH).isFile();
  } catch {
    return false;
  }
}

const describeIf = process.platform === "darwin" && helperReady() ? describe : describe.skip;

describeIf("on-demand camera helper", () => {
  const udid = `CAMDEMAND-${randomUUID().toUpperCase()}`;
  const shmName = `/sscam-od-${process.pid.toString(36)}`.slice(0, 31);
  const missingCamera = `missing-${udid}`;
  const logPath = join(CAMERA_STATE_DIR, `${udid}.log`);
  let ffi:
    | {
        shm_open: (name: Buffer, oflag: number, mode: number) => number;
        mmap: (len: bigint, prot: number, flags: number, fd: number) => unknown;
        munmap: (addr: unknown, len: bigint) => number;
        close: (fd: number) => number;
        toArrayBuffer: (ptr: unknown, len: number) => ArrayBuffer;
      }
    | undefined;
  let mapping: { ptr: unknown; fd: number; buffer: ArrayBuffer } | undefined;

  beforeAll(async () => {
    await spawnCameraHelper({
      udid,
      helperBin: HELPER_PATH,
      shmName,
      socketPath: cameraHelperSocketFile(udid),
      source: "webcam-on-demand",
      arg: missingCamera,
    });
    const { dlopen, FFIType, toArrayBuffer } = await import("bun:ffi");
    const handle = dlopen("libSystem.dylib", {
      shm_open: { args: [FFIType.cstring, FFIType.i32, FFIType.u16], returns: FFIType.i32 },
      mmap: {
        args: [FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i64],
        returns: FFIType.ptr,
      },
      munmap: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    ffi = {
      shm_open: (name, oflag, mode) => Number(handle.symbols.shm_open(name as never, oflag, mode) as number),
      mmap: (len, prot, flags, fd) =>
        handle.symbols.mmap(null as never, len as never, prot, flags, fd, 0n as never),
      munmap: (addr, len) => Number(handle.symbols.munmap(addr as never, len as never) as number),
      close: (fd) => Number(handle.symbols.close(fd) as number),
      toArrayBuffer: (ptr, len) => toArrayBuffer(ptr as never, 0, len),
    };
    const fd = ffi.shm_open(Buffer.from(`${shmName}\0`), 2, 0);
    expect(fd).toBeGreaterThanOrEqual(0);
    const ptr = ffi.mmap(BigInt(CONTROL_BYTES), 3, 1, fd);
    expect(ptr).toBeTruthy();
    mapping = { ptr, fd, buffer: ffi.toArrayBuffer(ptr, CONTROL_BYTES) };
  }, 10_000);

  afterAll(() => {
    if (mapping && ffi) {
      ffi.munmap(mapping.ptr, BigInt(CONTROL_BYTES));
      ffi.close(mapping.fd);
    }
    stopExistingHelper(udid);
  });

  test("stays idle until demand, retries a missing camera, then releases", async () => {
    expect(await readCameraStatus(udid)).toMatchObject({
      source: "webcam-on-demand",
      arg: missingCamera,
      webcamRequested: false,
      webcamActive: false,
    });

    const view = new DataView(mapping!.buffer);
    expect(view.getUint32(4, true)).toBeGreaterThanOrEqual(3);
    expect(view.getUint8(49)).toBe(1);

    const pulse = setInterval(() => {
      const seq = view.getUint32(DEMAND_SEQ_OFFSET, true);
      view.setUint32(DEMAND_SEQ_OFFSET, seq + 1, true);
    }, 150);
    try {
      const requested = await waitFor(async () => {
        const status = await readCameraStatus(udid);
        return status.webcamRequested === true;
      }, 2_000);
      expect(requested).toBe(true);
      expect(await readCameraStatus(udid)).toMatchObject({
        webcamRequested: true,
        webcamActive: false,
        webcamError: "no matching camera",
      });
      await Bun.sleep(2_200);
      const attempts = existsSync(logPath)
        ? (readFileSync(logPath, "utf8").match(/on-demand webcam: no matching camera/g) ?? [])
        : [];
      expect(attempts.length).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(pulse);
    }

    const released = await waitFor(async () => {
      const status = await readCameraStatus(udid);
      return status.webcamRequested === false && status.webcamError === undefined;
    }, 2_000);
    expect(released).toBe(true);
    expect(await readCameraStatus(udid)).toMatchObject({
      webcamRequested: false,
      webcamActive: false,
    });

    const switched = await sendCameraHelperCommand(udid, { action: "switch", source: "placeholder" });
    expect(switched.ok).toBe(true);
    expect(switched).not.toHaveProperty("webcamRequested");
  }, 15_000);
});

async function waitFor(check: () => Promise<boolean>, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await Bun.sleep(50);
  }
  return false;
}
