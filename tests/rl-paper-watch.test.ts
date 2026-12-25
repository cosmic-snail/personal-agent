import { describe, expect, it } from "vitest";
// @ts-expect-error ESM skill script module
import { extractArxivId, formatPaperMetadata, parseArxivAtom } from "../.agents/skills/rl-paper-watch/scripts/run.mjs";

describe("rl-paper-watch skill helpers", () => {
  it("extracts arXiv ID cleanly across abs/pdf/versioned URLs", () => {
    expect(extractArxivId("https://arxiv.org/abs/2612.12345v2")).toBe("2612.12345");
    expect(extractArxivId("http://arxiv.org/pdf/2501.00001v1.pdf")).toBe("2501.00001");
    expect(extractArxivId("https://example.com/no-arxiv")).toBe("");
  });

  it("parses arXiv Atom XML including comment and journal_ref", () => {
    const xml = `
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
        <entry>
          <id>http://arxiv.org/abs/2601.99999v1</id>
          <title>Synthetic Credit Assignment in Multi-Turn Agents</title>
          <summary>We propose a verifier-anchored synthetic reward decomposition.</summary>
          <published>2026-12-20T00:00:00Z</published>
          <author><name>Alice Example</name></author>
          <author><name>Bob Sample</name></author>
          <category term="cs.LG" />
          <arxiv:comment>Accepted to ICLR 2026 Oral</arxiv:comment>
          <arxiv:journal_ref>ICLR 2026</arxiv:journal_ref>
          <link rel="alternate" type="text/html" href="http://arxiv.org/abs/2601.99999v1" />
        </entry>
      </feed>`;
    const papers = parseArxivAtom(xml);
    expect(papers).toHaveLength(1);
    expect(papers[0].arxivId).toBe("2601.99999");
    expect(papers[0].comment).toBe("Accepted to ICLR 2026 Oral");
    expect(papers[0].journalRef).toBe("ICLR 2026");
    expect(papers[0].authorList).toEqual(["Alice Example", "Bob Sample"]);
  });

  it("formats venue and lab metadata from OpenAlex works and inferred author fallback", () => {
    const paper = {
      comment: "Accepted to NeurIPS 2026",
      journalRef: "",
    };
    const metaWork = formatPaperMetadata(paper, {
      venue: "NeurIPS",
      publicationYear: 2026,
      citedByCount: 42,
      source: "OpenAlex (arXiv DOI)",
      institutions: ["Example University", "Demo AI Lab"],
      inferredAuthorInstitutions: [],
    });
    expect(metaWork.venueLine).toContain("NeurIPS");
    expect(metaWork.venueLine).toContain("引用 42");
    expect(metaWork.labLine).toContain("Example University / Demo AI Lab");

    const metaInferred = formatPaperMetadata(
      { comment: "", journalRef: "" },
      {
        venue: "",
        publicationYear: null,
        citedByCount: null,
        institutions: [],
        inferredAuthorInstitutions: [
          { author: "Alice Example", institutions: ["Sample Lab"] },
        ],
      },
    );
    expect(metaInferred.venueLine).toContain("arXiv 预印本");
    expect(metaInferred.labLine).toContain("按作者 OpenAlex 档案推断");
    expect(metaInferred.labLine).toContain("Sample Lab");

    const metaEmpty = formatPaperMetadata({ comment: "", journalRef: "" }, null);
    expect(metaEmpty.labLine).toContain("暂未收录");
  });
});
