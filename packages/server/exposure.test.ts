import { describe, expect, test } from "bun:test";
import {
  buildTailnetUrl,
  cleanupServerExposures,
  createServerExposure,
  getExposureMode,
  parseTailnetHostFromStatusJson,
  parseTailnetPort,
} from "./exposure";

describe("server exposure", () => {
  test("is disabled by default", () => {
    expect(getExposureMode({})).toBe("none");
    expect(getExposureMode({ PLANNOTATOR_EXPOSE: "none" })).toBe("none");
    expect(getExposureMode({ PLANNOTATOR_EXPOSE: "disabled" })).toBe("none");
  });

  test("enables the Tailnet provider from env", () => {
    expect(getExposureMode({ PLANNOTATOR_EXPOSE: "tailnet" })).toBe("tailnet");
    expect(getExposureMode({ PLANNOTATOR_EXPOSE: "TAILSCALE" })).toBe("tailnet");
  });

  test("parses the current Tailnet DNS name from tailscale status json", () => {
    expect(
      parseTailnetHostFromStatusJson(
        JSON.stringify({
          Self: { DNSName: "emos-mac-studio.tail55aa7b.ts.net." },
        }),
      ),
    ).toBe("emos-mac-studio.tail55aa7b.ts.net");
  });

  test("normalizes Tailnet URL host input", () => {
    expect(
      buildTailnetUrl("https://emos-mac-studio.tail55aa7b.ts.net/", 19432),
    ).toBe("https://emos-mac-studio.tail55aa7b.ts.net:19432/");
  });

  test("uses the server port unless PLANNOTATOR_TAILNET_PORT overrides it", () => {
    expect(parseTailnetPort({}, 19432)).toBe(19432);
    expect(parseTailnetPort({ PLANNOTATOR_TAILNET_PORT: "20443" }, 19432)).toBe(
      20443,
    );
    expect(() =>
      parseTailnetPort({ PLANNOTATOR_TAILNET_PORT: "99999" }, 19432),
    ).toThrow("Invalid PLANNOTATOR_TAILNET_PORT");
  });

  test("starts and cleans up a Tailnet serve mapping", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const exposure = createServerExposure({
      localUrl: "http://localhost:51730",
      port: 51730,
      env: {
        PLANNOTATOR_EXPOSE: "tailnet",
        PLANNOTATOR_TAILNET_PORT: "19432",
      },
      runCommand: (command, args) => {
        calls.push({ command, args });
        if (args.join(" ") === "status --json") {
          return {
            status: 0,
            stdout: JSON.stringify({
              Self: { DNSName: "emos-mac-studio.tail55aa7b.ts.net." },
            }),
            stderr: "",
          };
        }
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(exposure?.url).toBe(
      "https://emos-mac-studio.tail55aa7b.ts.net:19432/",
    );
    expect(calls).toEqual([
      { command: "tailscale", args: ["status", "--json"] },
      {
        command: "tailscale",
        args: [
          "serve",
          "--bg",
          "--https=19432",
          "http://127.0.0.1:51730",
        ],
      },
    ]);

    exposure?.cleanup();

    expect(calls.at(-1)).toEqual({
      command: "tailscale",
      args: ["serve", "--https=19432", "off"],
    });
  });

  test("uses configured Tailnet host and tailscale binary", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const exposure = createServerExposure({
      localUrl: "http://localhost:51730",
      port: 51730,
      env: {
        PLANNOTATOR_EXPOSE: "tailnet",
        PLANNOTATOR_TAILNET_HOST: "custom.tail.ts.net",
        PLANNOTATOR_TAILSCALE_BIN: "/opt/bin/tailscale",
      },
      runCommand: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(exposure?.url).toBe("https://custom.tail.ts.net:51730/");
    expect(calls).toEqual([
      {
        command: "/opt/bin/tailscale",
        args: [
          "serve",
          "--bg",
          "--https=51730",
          "http://127.0.0.1:51730",
        ],
      },
    ]);
  });

  test("cleans all active exposures through the global cleanup registry", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const exposure = createServerExposure({
      localUrl: "http://localhost:51730",
      port: 51730,
      env: {
        PLANNOTATOR_EXPOSE: "tailnet",
        PLANNOTATOR_TAILNET_HOST: "custom.tail.ts.net",
      },
      runCommand: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: "", stderr: "" };
      },
    });

    expect(exposure?.url).toBe("https://custom.tail.ts.net:51730/");

    cleanupServerExposures();
    cleanupServerExposures();

    expect(
      calls.filter((call) => call.args.join(" ") === "serve --https=51730 off"),
    ).toHaveLength(1);
  });
});
