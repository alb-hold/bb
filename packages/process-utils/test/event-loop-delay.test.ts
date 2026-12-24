import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startEventLoopDelaySampler } from "../src/event-loop-delay.js";
import { execHostFile } from "../src/host-process.js";

vi.mock("../src/host-process.js", () => ({ execHostFile: vi.fn() }));

const nanosecondsPerMillisecond = 1_000_000;
const trRuns = 50;

function createHistogram() {
  const histogram = {
    disable: vi.fn(),
    enable: vi.fn(),
    max: 0,
    mean: 0,
    percentile: vi.fn(() => 0),
    reset: vi.fn(() => {
      histogram.max = 0;
    }),
  };
  return histogram;
}

interface RealHistogramTrial {
  maxAtCallbackMs: number;
  maxAtDeferredReadMs: number;
  stallCount: number;
  blockStallCount: number;
  otherStalls: number;
  blockStallMaxDelayMs: number;
}

interface RealHistogramStall {
  intervalMs: number;
  maxDelayMs: number;
  timerLagMs: number;
}

interface RealHistogramWindow {
  startMs: number;
  endMs: number;
}

async function runRealHistogramTrial(): Promise<RealHistogramTrial> {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  const stalls: Array<{
    stall: RealHistogramStall;
    window: RealHistogramWindow;
  }> = [];
  let maxAtCallbackMs = 0;
  let maxAtDeferredReadMs = 0;
  let sampleCount = 0;
  let lastSampleAtMs: number | undefined;
  let sampleWindow: RealHistogramWindow | undefined;
  let blockStartMs = 0;
  let blockEndMs = 0;
  let resolveTrial: ((result: RealHistogramTrial) => void) | undefined;
  const completed = new Promise<RealHistogramTrial>((resolve) => {
    resolveTrial = resolve;
  });
  const sampler = startEventLoopDelaySampler({
    histogram,
    intervalMs: 200,
    thresholdMs: 100,
    now: () => {
      const sampledAtMs = performance.now();
      if (lastSampleAtMs !== undefined) {
        sampleWindow = { startMs: lastSampleAtMs, endMs: sampledAtMs };
      }
      lastSampleAtMs = sampledAtMs;
      return sampledAtMs;
    },
    defer: (callback) => {
      maxAtCallbackMs = histogram.max / nanosecondsPerMillisecond;
      setImmediate(() => {
        maxAtDeferredReadMs = histogram.max / nanosecondsPerMillisecond;
        callback();
      });
    },
    onSample: ({ stall }) => {
      if (stall !== null && sampleWindow !== undefined) {
        stalls.push({ stall, window: sampleWindow });
      }
      sampleCount += 1;
      if (sampleCount === 3) {
        sampler.stop();
        const blockStalls = stalls.filter(
          ({ window }) =>
            window.startMs < blockEndMs && window.endMs > blockStartMs,
        );
        resolveTrial?.({
          maxAtCallbackMs,
          maxAtDeferredReadMs,
          stallCount: stalls.length,
          blockStallCount: blockStalls.length,
          otherStalls: stalls.length - blockStalls.length,
          blockStallMaxDelayMs: Math.max(
            0,
            ...blockStalls.map(({ stall }) => stall.maxDelayMs),
          ),
        });
      }
    },
  });
  setTimeout(() => {
    blockStartMs = performance.now();
    while (performance.now() - blockStartMs < 400) {}
    blockEndMs = performance.now();
  }, 100);
  return completed;
}

describe("event loop delay histogram sampler", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a forward wall-clock step when measuring timer lag", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    const samples: Array<{ maxDelayMs: number; timerLagMs: number } | null> =
      [];
    const sampler = startEventLoopDelaySampler({
      histogram: createHistogram(),
      onSample: ({ stall }) => samples.push(stall),
    });

    vi.advanceTimersByTime(5_000);
    vi.setSystemTime(new Date(Date.now() + 5_000));
    vi.advanceTimersByTime(5_000);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(samples).toEqual([null, null]);
    sampler.stop();
  });

  it("defers a late histogram tick and reports one 7,980 ms block", () => {
    vi.useFakeTimers();
    let now = 0;
    const histogram = createHistogram();
    const deferred: Array<() => void> = [];
    const samples: Array<{ maxDelayMs: number; timerLagMs: number } | null> =
      [];
    const sampler = startEventLoopDelaySampler({
      histogram,
      now: () => now,
      defer: (callback) => deferred.push(callback),
      onSample: ({ stall }) => samples.push(stall),
    });

    now = 12_000;
    vi.advanceTimersByTime(5_000);
    expect(samples).toHaveLength(0);
    expect(deferred).toHaveLength(1);
    histogram.max = 7_980 * nanosecondsPerMillisecond;
    deferred.shift()?.();
    now = 17_000;
    vi.advanceTimersByTime(5_000);

    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({ maxDelayMs: 7_980, timerLagMs: 7_000 });
    expect(samples[1]).toBeNull();
    sampler.stop();
  });

  it("keeps a larger independent histogram stall in the following window", () => {
    vi.useFakeTimers();
    let now = 0;
    const histogram = createHistogram();
    const deferred: Array<() => void> = [];
    const stalls: Array<{ maxDelayMs: number; timerLagMs: number }> = [];
    const sampler = startEventLoopDelaySampler({
      histogram,
      now: () => now,
      defer: (callback) => deferred.push(callback),
      onSample: ({ stall }) => {
        if (stall !== null) stalls.push(stall);
      },
    });

    now = 7_000;
    vi.advanceTimersByTime(5_000);
    histogram.max = 2_000 * nanosecondsPerMillisecond;
    deferred.shift()?.();
    histogram.max = 2_400 * nanosecondsPerMillisecond;
    now = 12_000;
    vi.advanceTimersByTime(5_000);

    expect(stalls).toHaveLength(2);
    expect(stalls[0]).toMatchObject({ maxDelayMs: 2_000, timerLagMs: 2_000 });
    expect(stalls[1]).toMatchObject({ maxDelayMs: 2_400, timerLagMs: 0 });
    sampler.stop();
  });

  it("reports a 30-second gap under the suspension guard as timer lag", () => {
    vi.useFakeTimers();
    let now = 0;
    const histogram = createHistogram();
    const deferred: Array<() => void> = [];
    const samples: Array<{ maxDelayMs: number; timerLagMs: number } | null> =
      [];
    const sampler = startEventLoopDelaySampler({
      histogram,
      now: () => now,
      defer: (callback) => deferred.push(callback),
      onSample: ({ stall }) => samples.push(stall),
    });

    now = 30_000;
    vi.advanceTimersByTime(5_000);
    deferred.shift()?.();
    now = 35_000;
    vi.advanceTimersByTime(5_000);

    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({
      maxDelayMs: 25_000,
      timerLagMs: 25_000,
    });
    expect(samples[1]).toBeNull();
    sampler.stop();
  });

  it("reports timer lag when the deferred histogram maximum is smaller", () => {
    vi.useFakeTimers();
    let now = 0;
    const histogram = createHistogram();
    const deferred: Array<() => void> = [];
    const samples: Array<{ maxDelayMs: number; timerLagMs: number } | null> =
      [];
    const sampler = startEventLoopDelaySampler({
      histogram,
      now: () => now,
      defer: (callback) => deferred.push(callback),
      onSample: ({ stall }) => samples.push(stall),
    });

    now = 7_000;
    vi.advanceTimersByTime(5_000);
    histogram.max = 1_500 * nanosecondsPerMillisecond;
    deferred.shift()?.();

    expect(samples[0]).toMatchObject({ maxDelayMs: 2_000, timerLagMs: 2_000 });
    sampler.stop();
  });

  it("does not report a deferred sample after stopping", () => {
    vi.useFakeTimers();
    let now = 0;
    const histogram = createHistogram();
    const deferred: Array<() => void> = [];
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({
      histogram,
      now: () => now,
      defer: (callback) => deferred.push(callback),
      onSample,
    });

    now = 7_000;
    vi.advanceTimersByTime(5_000);
    expect(deferred).toHaveLength(1);

    sampler.stop();
    deferred.shift()?.();

    expect(onSample).not.toHaveBeenCalled();
    expect(histogram.reset).not.toHaveBeenCalled();
  });

  it("suppresses gaps at or above the suspension guard", () => {
    vi.useFakeTimers();
    let now = 0;
    const samples: Array<{ stall: unknown }> = [];
    const sampler = startEventLoopDelaySampler({
      histogram: createHistogram(),
      now: () => now,
      onSample: (sample) => samples.push(sample),
    });

    now = 70_000;
    vi.advanceTimersByTime(5_000);

    expect(samples[0]?.stall).toBeNull();
    sampler.stop();
  });

  it("observes each real histogram late tick before the deferred read", async () => {
    const rows: RealHistogramTrial[] = [];
    for (let run = 0; run < trRuns; run += 1) {
      rows.push(await runRealHistogramTrial());
    }

    expect(rows).toHaveLength(trRuns);
    for (const row of rows) {
      expect(row.maxAtDeferredReadMs).toBeGreaterThanOrEqual(260);
      expect(row.blockStallCount).toBe(1);
      expect(row.blockStallMaxDelayMs).toBeGreaterThanOrEqual(260);
    }
    process.stdout.write(
      "TR_RESULT_BEGIN\nrun,maxAtCallbackMs,maxAtDeferredReadMs,stallCount,blockStallCount,otherStalls,blockStallMaxDelayMs\n",
    );
    rows.forEach((row, index) => {
      process.stdout.write(
        `${index + 1},${row.maxAtCallbackMs.toFixed(1)},${row.maxAtDeferredReadMs.toFixed(1)},${row.stallCount},${row.blockStallCount},${row.otherStalls},${row.blockStallMaxDelayMs.toFixed(1)}\n`,
      );
    });
    process.stdout.write(
      `TR_SUMMARY=${rows.filter((row) => row.maxAtDeferredReadMs >= 260 && row.blockStallCount === 1 && row.blockStallMaxDelayMs >= 260).length}/${trRuns}\nTR_RESULT_END\n`,
    );
  }, 60_000);
});

describe("event loop delay sampler", () => {
  let wallMs: number;
  let monotonicMs: number;
  let uptimeMs: number;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(execHostFile).mockReset();
    wallMs = 1_000_000;
    monotonicMs = 0;
    uptimeMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => wallMs);
    vi.spyOn(process.hrtime, "bigint").mockImplementation(
      () => BigInt(monotonicMs) * 1_000_000n,
    );
    vi.spyOn(os, "uptime").mockImplementation(() => uptimeMs / 1_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubPlatform(platform: NodeJS.Platform) {
    vi.stubGlobal(
      "process",
      Object.create(process, { platform: { value: platform } }),
    );
  }

  function advanceSample(gaps: {
    wallMs: number;
    monotonicMs: number;
    uptimeMs: number;
  }) {
    wallMs += gaps.wallMs;
    monotonicMs += gaps.monotonicMs;
    uptimeMs += gaps.uptimeMs;
    return vi.advanceTimersByTimeAsync(5_000);
  }

  it("reports a long awake stall on Linux", async () => {
    stubPlatform("linux");
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({ onSample });
    try {
      await advanceSample({
        wallMs: 95_000,
        monotonicMs: 95_000,
        uptimeMs: 95_000,
      });
      expect(onSample).toHaveBeenCalledWith({
        stall: expect.objectContaining({
          intervalMs: 5_000,
          maxDelayMs: 95_000,
          resolutionMs: 50,
          thresholdMs: 500,
        }),
        suspension: null,
      });
    } finally {
      sampler.stop();
    }
  });

  it("does not let a wall clock jump turn an awake Linux stall into sleep", async () => {
    stubPlatform("linux");
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({ onSample });
    try {
      await advanceSample({
        wallMs: 95_000,
        monotonicMs: 1_000,
        uptimeMs: 1_000,
      });
      expect(onSample).toHaveBeenCalledWith({
        stall: expect.objectContaining({ maxDelayMs: 1_000 }),
        suspension: null,
      });
    } finally {
      sampler.stop();
    }
  });

  it("keeps a macOS stall when the kernel sleep record precedes the sample", async () => {
    stubPlatform("darwin");
    vi.mocked(execHostFile).mockResolvedValue({
      stdout: "{ sec = 900, usec = 0 }\n{ sec = 990, usec = 0 }\n",
      stderr: "",
    });
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({ onSample });
    try {
      await advanceSample({
        wallMs: 95_000,
        monotonicMs: 95_000,
        uptimeMs: 95_000,
      });
      expect(onSample).toHaveBeenCalledWith({
        stall: expect.objectContaining({ maxDelayMs: 95_000 }),
        suspension: null,
      });
    } finally {
      sampler.stop();
    }
  });

  it("reports both suspension and the remaining awake delay on macOS", async () => {
    stubPlatform("darwin");
    vi.mocked(execHostFile).mockResolvedValue({
      stdout: "{ sec = 1001, usec = 0 }\n{ sec = 1091, usec = 0 }\n",
      stderr: "",
    });
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({ onSample });
    try {
      await advanceSample({
        wallMs: 95_000,
        monotonicMs: 95_000,
        uptimeMs: 95_000,
      });
      expect(onSample).toHaveBeenCalledWith({
        stall: expect.objectContaining({ maxDelayMs: 5_000 }),
        suspension: expect.objectContaining({ durationMs: 90_000 }),
      });
    } finally {
      sampler.stop();
    }
  });

  it.each(["linux", "darwin"] as const)(
    "reports system suspension separately on %s",
    async (platform) => {
      stubPlatform(platform);
      const sysctl = vi.mocked(execHostFile).mockResolvedValue({
        stdout: "{ sec = 1000, usec = 0 }\n{ sec = 1090, usec = 0 }\n",
        stderr: "",
      });
      const onSample = vi.fn();
      const sampler = startEventLoopDelaySampler({ onSample });
      try {
        await advanceSample({
          wallMs: 90_050,
          monotonicMs: platform === "linux" ? 50 : 90_050,
          uptimeMs: 90_050,
        });
        expect(onSample).toHaveBeenCalledWith({
          stall: null,
          suspension: expect.objectContaining({ durationMs: 90_000 }),
        });
        expect(sysctl).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);

        await advanceSample({ wallMs: 5_000, monotonicMs: 50, uptimeMs: 50 });
        expect(onSample).toHaveBeenLastCalledWith({
          stall: null,
          suspension: null,
        });
      } finally {
        sampler.stop();
      }
    },
  );

  it("treats a long gap as probable sleep on Windows", async () => {
    stubPlatform("win32");
    const onSample = vi.fn();
    const sampler = startEventLoopDelaySampler({ onSample });
    try {
      await advanceSample({ wallMs: 90_000, monotonicMs: 90_000, uptimeMs: 0 });
      expect(onSample).toHaveBeenLastCalledWith({
        stall: null,
        suspension: null,
      });

      await advanceSample({ wallMs: 3_000, monotonicMs: 3_000, uptimeMs: 0 });
      expect(onSample).toHaveBeenLastCalledWith({
        stall: expect.objectContaining({ maxDelayMs: 3_000 }),
        suspension: null,
      });
      expect(execHostFile).not.toHaveBeenCalled();
    } finally {
      sampler.stop();
    }
  });
});
