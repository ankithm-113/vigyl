# AI governance: what the evidence pack maps to, and what is not verified

Checked on 2026-12-25. Read this before relying on `vigyl governance export` for anything.

## Disclaimer

**This is not legal advice.** Vigyl keeps records: what its agents did, who approved it, which model answered,
what oversight was configured and whether the audit log is intact. Records are not compliance. Whether a
deployment is in scope of the EU AI Act at all (most operations automation is not a high-risk system under
Annex III), which obligations apply, and whether these records are enough is for you, your counsel and your
auditor to decide. Nothing Vigyl produces is a certification, a conformity assessment or an audit opinion.

## EU AI Act (Regulation (EU) 2024/1689)

Read from the European Commission's AI Act Service Desk, which shows the consolidated text "as at 27 July 2026"
and marks the passages the Digital Omnibus on AI changed.

| Article | What it asks (short) | Who | Checked text | Changed by the Omnibus? |
|---|---|---|---|---|
| Art. 12 record-keeping | high-risk systems technically allow "automatic recording of events (logs) over the lifetime of the system" | providers build it; deployers keep the logs | [article-12](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-12) | not marked as changed |
| Art. 14 human oversight | high-risk systems are designed so natural persons can oversee them, understand them and stop or override them | providers design it; deployers assign it (Art. 26(2)) | [article-14](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-14) | 14(1) and 14(4) not marked as changed |
| Art. 26(1) | use the system in accordance with its instructions for use | deployers | [article-26](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-26) | not marked as changed |
| Art. 26(2) | "assign human oversight to natural persons who have the necessary competence, training and authority" | deployers | same | not marked as changed |
| Art. 26(5) | monitor operation; tell the provider and authority of a risk or serious incident; suspend use | deployers | same | not marked as changed |
| Art. 26(6) | keep the automatically generated logs under their control "of at least six months", unless other law says otherwise | deployers | same | not marked as changed |
| Art. 4 AI literacy | measures supporting AI literacy of staff who operate AI systems | providers and deployers | secondary source only (see below) | softened by the Omnibus, per secondary source |
| Art. 113 dates | see the next table | | [article-113](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-113) | amended |

### Dates of application (Art. 113 as amended)

| What | Applies from |
|---|---|
| Chapters I and II (including Art. 4) | 2 February 2025 |
| General-purpose AI models (Chapter V) | 2 August 2025 |
| General rule (including Art. 50 transparency), unless stated otherwise | 2 August 2026 |
| High-risk systems listed in Annex III (Art. 6(2)) | **2 December 2027** (was 2 August 2026) |
| High-risk systems in Annex I products (Art. 6(1)) | **2 August 2028** |

The Digital Omnibus on AI was published in the Official Journal on 24 July 2026 and entered into force on 27 July
2026, according to [Lewis Silkin](https://www.lewissilkin.com/insights/2026/07/27/the-digital-omnibus-on-ai-enters-into-force-today-102nedo)
(a law firm, not an official source). The Omnibus regulation's own number and text in the Official Journal were
**not read** for this page: EUR-Lex did not return a readable page to our fetch, and the European Parliament
legislative train page refused it. The dates above are from the Commission's Service Desk consolidated text.

## ISO/IEC 42001:2023 (AI management systems)

The standard is paid; its text was **not read**. What is listed here is the structure of Annex A ("Reference
control objectives and controls", normative) as given by the
[iTeh catalogue entry](https://standards.iteh.ai/catalog/standards/iso/bd05d78b-c39b-4578-b771-cf7c184d9410/iso-iec-42001-2023)
and its free preview, and repeated by several secondary sources. The ISO page
([iso.org/standard/42001](https://www.iso.org/standard/42001)) refused our fetch. Control-by-control wording
and counts differ between secondary sources; check a licensed copy.

| Annex A area | Theme | What a Vigyl record can support |
|---|---|---|
| A.2 | Policies related to AI | the governance settings in the pack (approved models, residency) |
| A.3 | Internal organization (roles, responsibilities) | approvers, two-person rules, team roles from the SOC 2 access review |
| A.4 | Resources for AI systems | the model and provider list; tool servers and their regions |
| A.5 | Assessing impacts of AI systems | not covered: an impact assessment is a document people write |
| A.6 | AI system life cycle | model changes (config_changed entries), A/B and routing settings |
| A.7 | Data for AI systems | data classes, the approved-model list, residency, masking |
| A.8 | Information for interested parties | not covered |
| A.9 | Use of AI systems | actions, approvals, autonomy levels, refusals, reasoning trails |
| A.10 | Third-party and customer relationships | providers and tool servers used, with their endpoint regions |

## What the evidence pack maps to

`vigyl governance export` writes `mapping.json` / `mapping.csv` with one row per item below, each with
`verified` set to what this page says:

| Reference | Evidence in the pack | verified |
|---|---|---|
| EU AI Act Art. 12 / Art. 26(6) logs | `actions` (audit entries), `chain` (hash chain check), `models` | yes (Service Desk text) |
| EU AI Act Art. 14 / Art. 26(2) human oversight | `approvals` (approver, channel, time), `oversight` (approval rules, autonomy, two-person, step-up, guard) | yes (Service Desk text) |
| EU AI Act Art. 26(5) monitoring and incidents | `incidents`, refusals (`governance_decision`, `guard_decision`) | yes (Service Desk text) |
| EU AI Act Art. 4 AI literacy | not covered (training records live elsewhere) | no |
| ISO/IEC 42001 A.6, A.7, A.9, A.10 | `models`, `oversight.governance`, `actions`, `approvals` | no (structure only, from secondary sources) |

## Still to check by a person

- The Omnibus regulation as published in the Official Journal (number, final text of Art. 4 and Art. 113).
- Whether any national law sets a different log retention than Art. 26(6)'s six months for your use.
- ISO/IEC 42001 Annex A control wording, from a licensed copy.
- Whether your Vigyl deployment is an AI system in scope at all, and in which role (deployer, provider).
