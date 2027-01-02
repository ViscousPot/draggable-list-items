import assert from "node:assert";
import { browser } from "@wdio/globals";
import { drag, below, locateOrFail } from "../../lib/drag.mjs";
import { openClean, docText, handleCount } from "../../lib/obsidian.mjs";

describe("mobile emulation", function () {
	it("tags the body with dli-mobile and keeps handles visible", async function () {
		await openClean("bullets.md");
		const info = await browser.execute(() => {
			const h = document.querySelector(".dli-handle");
			const cs = h ? getComputedStyle(h) : null;
			return {
				mobile: document.body.classList.contains("dli-mobile"),
				opacity: cs ? cs.opacity : null,
				visibility: cs ? cs.visibility : null,
			};
		});
		assert.strictEqual(info.mobile, true, "body must carry dli-mobile");
		assert.ok(info.opacity !== "0", `handles must be visible without hover, opacity=${info.opacity}`);
		assert.strictEqual(info.visibility, "visible");
	});

	it("keeps live preview handles clear of list bullets", async function () {
		await openClean("bullets.md");
		const rows = await browser.execute(() => {
			const handles = Array.from(document.querySelectorAll(".dli-handle-cm")).filter(
				(h) => {
					const r = h.getBoundingClientRect();
					return r.width > 0 && r.height > 0;
				},
			);
			return Array.from(document.querySelectorAll(".cm-line.HyperMD-list-line")).map(
				(line) => {
					const marker = line.querySelector(".cm-formatting-list");
					const lineRect = line.getBoundingClientRect();
					const handle = handles.find((h) => {
						const hr = h.getBoundingClientRect();
						const cy = hr.top + hr.height / 2;
						return cy >= lineRect.top - 2 && cy <= lineRect.bottom + 2;
					});
					const hr = handle ? handle.getBoundingClientRect() : null;
					const mr = marker ? marker.getBoundingClientRect() : null;
					return {
						text: (line.textContent || "").trim(),
						handleRight: hr ? hr.right : null,
						markerLeft: mr ? mr.left : null,
					};
				},
			);
		});
		assert.ok(rows.length > 0, "expected list lines");
		for (const row of rows) {
			assert.ok(row.handleRight != null, `missing handle for ${row.text}`);
			assert.ok(row.markerLeft != null, `missing bullet for ${row.text}`);
			assert.ok(
				row.handleRight <= row.markerLeft + 0.5,
				`handle overlaps bullet on "${row.text}": handleRight=${row.handleRight} markerLeft=${row.markerLeft}`,
			);
		}
	});

	it("reorders an item by dragging its handle on mobile", async function () {
		await openClean("bullets.md");
		const delta = await locateOrFail("delta");
		await drag("bravo", below(delta));

		assert.strictEqual(
			await docText(),
			"# Bullets\n\n- alpha\n- charlie\n- delta\n- bravo\n",
			"bravo should sit after delta on mobile",
		);
	});

	it("renders reading-view handles on mobile", async function () {
		await openClean("bullets.md", { mode: "preview" });
		assert.strictEqual(
			await handleCount(),
			4,
			"reading view should render a handle per item on mobile",
		);
	});
});