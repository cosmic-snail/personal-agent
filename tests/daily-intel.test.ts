import { describe, expect, it } from "vitest";
// @ts-expect-error ESM skill script module
import { parseFeedXml } from "../.agents/skills/daily-intel/scripts/run.mjs";
import { matchesCron } from "../src/cron-runner.js";

describe("Daily Intel Feed Parser & Cron", () => {
  it("parses RSS 2.0 items cleanly", () => {
    const rss = `
      <rss><channel>
        <item>
          <title><![CDATA[Local AI Agents on RTX 2080 Ti]]></title>
          <link>https://example.com/1</link>
          <description><p>Fast local inference.</p></description>
        </item>
      </channel></rss>`;
    const items = parseFeedXml(rss, "HN", "AI");
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Local AI Agents on RTX 2080 Ti");
    expect(items[0].link).toBe("https://example.com/1");
    expect(items[0].summary).toBe("Fast local inference.");
  });

  it("parses Atom entries cleanly", () => {
    const atom = `
      <feed>
        <entry>
          <title>科技爱好者周刊</title>
          <link href="https://example.com/atom-1" />
          <summary>本期亮点汇总</summary>
        </entry>
      </feed>`;
    const items = parseFeedXml(atom, "Ruan", "Weekly");
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("科技爱好者周刊");
    expect(items[0].link).toBe("https://example.com/atom-1");
  });

  it("matches standard 5-field cron expressions", () => {
    const d = new Date(2026, 11, 23, 8, 30, 0);
    expect(matchesCron("30 8 * * *", d)).toBe(true);
    expect(matchesCron("0 8 * * *", d)).toBe(false);
    expect(matchesCron("*/15 8 * * *", d)).toBe(true);
  });
});
