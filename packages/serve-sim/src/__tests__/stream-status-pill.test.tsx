import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StreamStatusPill } from "../client/components/stream-status-pill";

describe("StreamStatusPill", () => {
  test("renders live state", () => {
    const html = renderToStaticMarkup(<StreamStatusPill streaming />);

    expect(html).toContain('data-testid="stream-status-pill"');
    expect(html).toContain(">live</span>");
    expect(html).not.toContain("connecting");
  });

  test("renders connecting state", () => {
    const html = renderToStaticMarkup(<StreamStatusPill streaming={false} />);

    expect(html).toContain("connecting");
    expect(html).not.toContain(">live</span>");
  });

  test("a silent stream being reconnected (read-idle, #103) shows connecting, not an error", () => {
    const html = renderToStaticMarkup(
      <StreamStatusPill streaming={false} error={{ status: 0, error: "stream_idle", reason: "No stream data for 5000 ms", retryInMs: 500 }} />,
    );

    expect(html).toContain(">connecting</span>");
    expect(html).not.toContain("error");
    expect(html).not.toContain("--serve-sim-danger");
  });

  test("other dropped streams still show the error state", () => {
    for (const error of ["no_response", "stream_interrupted", "stream_ended"]) {
      const html = renderToStaticMarkup(
        <StreamStatusPill streaming={false} error={{ status: 0, error, reason: "x", retryInMs: 500 }} />,
      );
      expect(html).toContain("error · no response");
      expect(html).toContain("--serve-sim-danger");
    }
  });
});
