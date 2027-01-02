import {
	EditorView,
	ViewPlugin,
	ViewUpdate,
	PluginValue,
} from "@codemirror/view";
import { foldCode, unfoldCode, foldedRanges, foldable, foldEffect } from "@codemirror/language";
import { StateEffect } from "@codemirror/state";
import { App, Editor, ItemView, MarkdownView, Platform, TFile } from "obsidian";
import { findAllGroups, Group } from "../list/parse";
import {
	moveItemCrossGroup,
	extractItemFromText,
	insertItemIntoText,
	remapLines,
	moveParams,
	makeChildItem,
	insertAsChild,
} from "../list/reorder";
import { beginDrag } from "../drag/controller";
import { DragSession, GroupSlot, CrossFileResult } from "../drag/types";
import { DraggableListSettings } from "../settings";

const HANDLE_CLASS = "dli-handle";
const HANDLE_CM_CLASS = "dli-handle-cm";
const SHOW_CLASS = "dli-show";
const OVERLAY_CLASS = "dli-cm-overlay";

function lineNumber(cm: EditorView, el: HTMLElement): number | null {
	try {
		return cm.state.doc.lineAt(cm.posAtDOM(el)).number - 1;
	} catch {
		return null;
	}
}

function unionRect(els: HTMLElement[]): DOMRect {
	let top = Infinity;
	let bottom = -Infinity;
	for (const el of els) {
		const r = el.getBoundingClientRect();
		if (r.top < top) top = r.top;
		if (r.bottom > bottom) bottom = r.bottom;
	}
	return new DOMRect(0, top, 0, bottom - top);
}

function listMarkerRect(lineEl: HTMLElement): DOMRect | null {
	const marker = lineEl.querySelector<HTMLElement>(
		".cm-formatting-list, .task-list-item-checkbox",
	);
	if (!marker) return null;
	const rect = marker.getBoundingClientRect();
	return rect.width > 0 || rect.height > 0 ? rect : null;
}

interface HandleEntry {
	handle: HTMLElement;
	cleanup: () => void;
	lineNum: number;
	indent: number;
}

interface CmEditor extends Editor {
	cm: EditorView;
}

export function buildLivePreviewExtension(
	getSettings: () => DraggableListSettings,
	app: App,
) {
	return ViewPlugin.fromClass(
		class implements PluginValue {
			view: EditorView;
			overlay: HTMLDivElement;
			handles = new Map<HTMLElement, HandleEntry>();
			scheduled = false;
			scrollListener: () => void;
			hoveredLineEl: HTMLElement | null = null;
			hoverPending = false;
			getSettings: () => DraggableListSettings;
			app: App;

			constructor(view: EditorView) {
				this.view = view;
				this.app = app;
				this.getSettings = getSettings;
				this.overlay = activeDocument.createElement("div");
				this.overlay.className = OVERLAY_CLASS;
				view.scrollDOM.appendChild(this.overlay);
				this.scrollListener = () => this.schedule();
				view.scrollDOM.addEventListener("scroll", this.scrollListener, {
					passive: true,
				});
				this.schedule();
			}

			update(u: ViewUpdate): void {
				if (u.docChanged || u.viewportChanged || u.geometryChanged) {
					this.schedule();
				}
			}

			destroy(): void {
				this.view.scrollDOM.removeEventListener(
					"scroll",
					this.scrollListener,
				);
				for (const { cleanup } of this.handles.values()) cleanup();
				this.handles.clear();
				this.overlay.remove();
			}

			schedule(): void {
				if (this.scheduled) return;
				this.scheduled = true;
				window.requestAnimationFrame(() => {
					this.scheduled = false;
					this.scan();
				});
			}

			scan(): void {
				const lineEls = Array.from(
					this.view.contentDOM.querySelectorAll<HTMLElement>(
						".cm-line.HyperMD-list-line, .cm-line.HyperMD-task-line",
					),
				);

				const seen = new Set<HTMLElement>();
				const overlayRect = this.overlay.getBoundingClientRect();

				for (const lineEl of lineEls) {
					seen.add(lineEl);
					let entry = this.handles.get(lineEl);
					if (!entry) {
						entry = this.createHandle(lineEl);
						this.overlay.appendChild(entry.handle);
						this.handles.set(lineEl, entry);
					}
					const r = lineEl.getBoundingClientRect();
					const rowRange = activeDocument.createRange();
					rowRange.selectNodeContents(lineEl);
					const rowCount = new Set(
						Array.from(rowRange.getClientRects()).map((rect) =>
							Math.round(rect.top),
						),
					).size;

					let contentLeft: number | null = null;
					let rowTop: number | null = null;
					let rowHeight: number | null = null;
					const linePos = this.view.posAtDOM(lineEl);
					if (linePos >= 0 && linePos <= this.view.state.doc.length) {
						const line = this.view.state.doc.lineAt(linePos);
						const indent = /^\s*/.exec(line.text)?.[0].length ?? 0;
						const coords = this.view.coordsAtPos(
							line.from + indent,
						);
						if (coords) {
							contentLeft = coords.left;
							if (rowCount > 1) {
								rowTop = coords.top;
								rowHeight = coords.bottom - coords.top;
							}
						}
						entry.lineNum = line.number - 1;
						entry.indent = indent;
					}

					const markerRect = listMarkerRect(lineEl);
					const handleWidth = entry.handle.getBoundingClientRect().width;
					const gap = 2;
					let left: number;
					if (Platform.isMobile && markerRect && handleWidth > 0) {
						left =
							markerRect.left -
							overlayRect.left -
							handleWidth -
							gap;
					} else {
						const offset = Platform.isMobile ? 18 : 14;
						left =
							(contentLeft ?? r.left) -
							overlayRect.left -
							offset;
					}
					const top = (rowTop ?? r.top) - overlayRect.top;
					entry.handle.style.top = `${top}px`;
					entry.handle.style.left = `${left}px`;
					entry.handle.style.height = `${rowHeight ?? r.height}px`;
				}

				for (const [el, entry] of this.handles) {
					if (!seen.has(el)) {
						entry.cleanup();
						entry.handle.remove();
						this.handles.delete(el);
					}
				}
			}

			createHandle(lineEl: HTMLElement): HandleEntry {
				const handle = activeDocument.createElement("span");
				handle.className = `${HANDLE_CLASS} ${HANDLE_CM_CLASS}`;
				handle.textContent = "⋮⋮";
				handle.draggable = false;

				const onEnter = () => this.setHover(lineEl);
				const onLeave = () => this.setHover(null);
				lineEl.addEventListener("mouseenter", onEnter);
				lineEl.addEventListener("mouseleave", onLeave);
				handle.addEventListener("mouseenter", onEnter);
				handle.addEventListener("mouseleave", onLeave);

				const onDown = (ev: PointerEvent) => {
					if (ev.button !== 0) return;
					ev.preventDefault();
					ev.stopPropagation();
					this.onHandle(ev, lineEl);
				};
				handle.addEventListener("pointerdown", onDown);
				handle.addEventListener("mousedown", (ev) =>
					ev.preventDefault(),
				);
				handle.addEventListener("dragstart", (ev) =>
					ev.preventDefault(),
				);
				handle.addEventListener("contextmenu", (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					this.toggleFold(lineEl);
				});

				const cleanup = () => {
					lineEl.removeEventListener("mouseenter", onEnter);
					lineEl.removeEventListener("mouseleave", onLeave);
				};
				return { handle, cleanup, lineNum: -1, indent: 0 };
			}

			setHover(lineEl: HTMLElement | null): void {
				this.hoveredLineEl = lineEl;
				if (this.hoverPending) return;
				this.hoverPending = true;
				window.requestAnimationFrame(() => {
					this.hoverPending = false;
					this.reconcileHover();
				});
			}

			reconcileHover(): void {
				for (const e of this.handles.values()) {
					e.handle.classList.remove(SHOW_CLASS);
				}
				const lineEl = this.hoveredLineEl;
				if (!lineEl) return;
				const target = this.handles.get(lineEl);
				if (!target) return;
				target.handle.classList.add(SHOW_CLASS);
				let currentIndent = target.indent;
				if (currentIndent === 0) return;
				const candidates = Array.from(this.handles.values())
					.filter(
						(e) =>
							e.lineNum < target.lineNum &&
							e.indent < target.indent,
					)
					.sort((a, b) => b.lineNum - a.lineNum);
				for (const e of candidates) {
					if (e.indent < currentIndent) {
						e.handle.classList.add(SHOW_CLASS);
						currentIndent = e.indent;
						if (currentIndent === 0) return;
					}
				}
			}

			toggleFold(lineEl: HTMLElement): void {
				const view = this.view;
				const chevron = lineEl.querySelector<HTMLElement>(
					".cm-fold-indicator, .collapse-icon, [class*='fold-indicator']",
				);
				if (chevron) {
					chevron.click();
					return;
				}

				const pos = view.posAtDOM(lineEl);
				const line = view.state.doc.lineAt(pos);
				const selection = { anchor: line.from };
				let folded: { from: number; to: number } | null = null;
				const ranges = foldedRanges(view.state);
				ranges.between(line.from, line.to, (from, to) => {
					if (from <= line.to) folded = { from, to };
				});
				view.dispatch({ selection });
				if (folded) {
					unfoldCode(view);
				} else {
					foldCode(view);
				}
			}

			onHandle(ev: PointerEvent, lineEl: HTMLElement): void {
				const view = this.view;
				const pos = view.posAtDOM(lineEl);
				const lineNum = view.state.doc.lineAt(pos).number - 1;
				const docText = view.state.doc.toString();
				const lines = docText.split("\n");

				const allGroups = findAllGroups(lines);
				const groupIdx = allGroups.findIndex((g) =>
					g.items.some((it) => it.startLine === lineNum),
				);
				if (groupIdx < 0) return;

				const group = allGroups[groupIdx]!;
				const sourceItemIdx = group.items.findIndex(
					(it) => it.startLine === lineNum,
				);
				if (sourceItemIdx < 0) return;

				const lineMap = new Map<number, HTMLElement>();
				const cmLines = view.contentDOM.querySelectorAll(".cm-line");
				for (const node of Array.from(cmLines)) {
					const lineEl2 = node as HTMLElement;
					const num = lineNumber(view, lineEl2);
					if (num !== null) lineMap.set(num, lineEl2);
				}

				const allGroupSlots: GroupSlot[] = [];
				for (const g of allGroups) {
					const groupEls: HTMLElement[][] = [];
					const itemRects: DOMRect[] = [];
					const itemIdxs: number[] = [];
					const subtreeBottoms: number[] = [];
					for (let i = 0; i < g.items.length; i++) {
						const item = g.items[i]!;
						const els: HTMLElement[] = [];
						for (
							let ln = item.startLine;
							ln <= item.endLine;
							ln++
						) {
							const el = lineMap.get(ln);
							if (el) els.push(el);
						}
						if (els.length === 0) continue;
						groupEls.push(els);
						const r = els[0]!.getBoundingClientRect();
						itemRects.push(r);
						itemIdxs.push(i);
						subtreeBottoms.push(unionRect(els).bottom);
					}
					if (groupEls.length === 0) continue;
					allGroupSlots.push({ group: g, groupEls, itemRects, itemIdxs, subtreeBottoms });
				}

const sourceSlot = allGroupSlots.find((s) => s.group === group);
			if (!sourceSlot || sourceSlot.groupEls.length === 0) return;

				const sourceFile =
					getFileForCM(this.app, this.view) ??
					this.app.workspace.getActiveFile();
				if (!sourceFile) return;

				const settings = this.getSettings();
				const session: DragSession = {
					group,
					sourceItemIdx,
					sourceEl: lineEl,
					groupEls: sourceSlot.groupEls,
					allGroups: allGroupSlots,
					enableCrossGroupDrag: settings.enableCrossGroupDrag,
					enableCrossFileDrag: settings.enableCrossFileDrag,
					app: this.app,
					sourceFile,
					queryCrossFile: (x, y) =>
						queryCrossFileCM(this.app, sourceFile, this.view, x, y),
					commit: ({
						fromIdx,
						toIdx,
						fromGroup,
						toGroup,
						crossFile,
						asChild,
					}) => {
						if (crossFile) {
							return commitCrossFileMoveCM(
								view,
								this.app,
								fromGroup,
								fromIdx,
								toGroup,
								toIdx,
								crossFile,
								asChild,
							);
						}
						commitMoveCM(view, fromGroup, fromIdx, toGroup, toIdx, asChild);
						return;
					},
				};

				beginDrag(session, ev);
			}
		},
	);
}

function commitMoveCM(
	view: EditorView,
	fromGroup: Group,
	fromIdx: number,
	toGroup: Group,
	toIdx: number,
	asChild = false,
): void {
	const anchorLine = fromGroup.items[fromIdx]?.startLine;
	if (anchorLine === undefined) return;
	const docText = view.state.doc.toString();
	const lines = docText.split("\n");
	const allGroups = findAllGroups(lines);

	const freshFrom = allGroups.find((g) =>
		g.items.some((it) => it.startLine === anchorLine),
	);
	if (!freshFrom) return;
	const freshFromIdx = freshFrom.items.findIndex(
		(it) => it.startLine === anchorLine,
	);
	if (freshFromIdx < 0) return;

	let result: string | null;
	let move: { s: number; e: number; t: number } | null = null;
	let affectedStart: number;
	let affectedEnd: number;
	if (asChild) {
		const parentAnchor = toGroup.items[toIdx]?.startLine;
		if (parentAnchor === undefined) return;
		const freshParent = allGroups.find((g) =>
			g.items.some((it) => it.startLine === parentAnchor),
		);
		if (!freshParent) return;
		const parentIdx = freshParent.items.findIndex(
			(it) => it.startLine === parentAnchor,
		);
		if (parentIdx < 0) return;
		const child = makeChildItem(
			docText,
			freshFrom,
			freshFromIdx,
			freshParent,
			parentIdx,
		);
		if (!child) return;
		result = child.text;
		move = { s: child.s, e: child.e, t: child.t };
		affectedStart = Math.min(
			freshFrom.items[0]!.startLine,
			freshParent.items[0]!.startLine,
		);
		affectedEnd = Math.max(
			freshFrom.items[freshFrom.items.length - 1]!.endLine,
			freshParent.items[freshParent.items.length - 1]!.endLine,
		);
	} else {
		const targetAnchor = toGroup.items[0]!.startLine;
		const freshTo = allGroups.find((g) =>
			g.items.some((it) => it.startLine === targetAnchor),
		);
		if (!freshTo) return;
		result = moveItemCrossGroup(
			docText,
			freshFrom,
			freshFromIdx,
			freshTo,
			toIdx,
		);
		if (!result) return;
		move = moveParams(freshFrom, freshFromIdx, freshTo, toIdx);
		affectedStart = Math.min(
			freshFrom.items[0]!.startLine,
			freshTo.items[0]!.startLine,
		);
		affectedEnd = Math.max(
			freshFrom.items[freshFrom.items.length - 1]!.endLine,
			freshTo.items[freshTo.items.length - 1]!.endLine,
		);
	}

	const folds = snapshotFolds(view);
	const newLines = result.split("\n");
	const from = view.state.doc.line(affectedStart + 1).from;
	const to = view.state.doc.line(affectedEnd + 1).to;
	const newSlice = newLines.slice(affectedStart, affectedEnd + 1).join("\n");
	view.dispatch({
		changes: { from, to, insert: newSlice },
	});
	if (move) restoreFolds(view, folds, move.s, move.e, move.t);
}

function snapshotFolds(
	view: EditorView,
): { headerLine: number; toLine: number }[] {
	const folds: { headerLine: number; toLine: number }[] = [];
	const doc = view.state.doc;
	foldedRanges(view.state).between(0, doc.length, (from, to) => {
		folds.push({
			headerLine: doc.lineAt(from).number,
			toLine: doc.lineAt(to).number,
		});
	});
	return folds;
}

function restoreFolds(
	view: EditorView,
	folds: { headerLine: number; toLine: number }[],
	s: number,
	e: number,
	t: number,
): void {
	if (folds.length === 0) return;
	const effects: StateEffect<unknown>[] = [];
	const doc = view.state.doc;
	for (const f of folds) {
		const [h, tl] = remapLines(s, e, t, [f.headerLine - 1, f.toLine - 1]);
		const headerLine = h! + 1;
		const toLine = tl! + 1;
		if (toLine <= headerLine + 1) continue;
		const line = doc.line(headerLine);
		const range = foldable(view.state, line.from, line.to);
		if (!range) continue;
		if (doc.lineAt(range.to).number !== toLine) continue;
		effects.push(foldEffect.of(range));
	}
	if (effects.length) view.dispatch({ effects });
}

function getFileForCM(app: App, cm: EditorView): TFile | null {
	for (const leaf of app.workspace.getLeavesOfType("markdown")) {
		const editor = (leaf.view as MarkdownView).editor;
		if (!editor) continue;
		if ((editor as CmEditor).cm === cm) {
			return (leaf.view as MarkdownView).file ?? null;
		}
	}
	return null;
}

function getCMFromLeaf(app: App, file: TFile): EditorView | null {
	for (const leaf of app.workspace.getLeavesOfType("markdown")) {
		const view = leaf.view as ItemView;
		if ((view as MarkdownView).file !== file) continue;
		const editor = (view as MarkdownView).editor;
		if (!editor) return null;
		return (editor as CmEditor).cm ?? null;
	}
	return null;
}

function queryCrossFileCM(
	app: App,
	sourceFile: TFile,
	_sourceView: EditorView,
	x: number,
	y: number,
): CrossFileResult | null {
	for (const leaf of app.workspace.getLeavesOfType("markdown")) {
		const leafView = leaf.view;
		if ((leafView as MarkdownView).file === sourceFile) continue;
		const editor = (leafView as MarkdownView).editor;
		if (!editor) continue;
		const cm = (editor as CmEditor).cm as EditorView | undefined;
		if (!cm) continue;
		const rect = cm.contentDOM.getBoundingClientRect();
		if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)
			continue;

		const docText = cm.state.doc.toString();
		const lines = docText.split("\n");
		const allGroups = findAllGroups(lines);
		const lineMap = new Map<number, HTMLElement>();
		for (const node of Array.from(
			cm.contentDOM.querySelectorAll(".cm-line"),
		)) {
			const el = node as HTMLElement;
			const num = lineNumber(cm, el);
			if (num !== null) lineMap.set(num, el);
		}
		const allGroupSlots: GroupSlot[] = [];
		for (const g of allGroups) {
			const groupEls: HTMLElement[][] = [];
			const itemRects: DOMRect[] = [];
			const itemIdxs: number[] = [];
			const subtreeBottoms: number[] = [];
			for (let i = 0; i < g.items.length; i++) {
				const item = g.items[i]!;
				const els: HTMLElement[] = [];
				for (let ln = item.startLine; ln <= item.endLine; ln++) {
					const el = lineMap.get(ln);
					if (el) els.push(el);
				}
				if (els.length === 0) continue;
				groupEls.push(els);
				const r = els[0]!.getBoundingClientRect();
				itemRects.push(r);
				itemIdxs.push(i);
				subtreeBottoms.push(unionRect(els).bottom);
			}
			if (groupEls.length === 0) continue;
			allGroupSlots.push({ group: g, groupEls, itemRects, itemIdxs, subtreeBottoms });
		}
		if (allGroupSlots.length === 0) continue;
		const targetFile = (leafView as MarkdownView).file;
		if (!(targetFile instanceof TFile)) continue;
		return { file: targetFile, allGroups: allGroupSlots };
	}
	return null;
}

async function commitCrossFileMoveCM(
	sourceView: EditorView,
	app: App,
	fromGroup: Group,
	fromIdx: number,
	toGroup: Group,
	toIdx: number,
	targetFile: TFile,
	asChild = false,
): Promise<void> {
	const anchorLine = fromGroup.items[fromIdx]?.startLine;
	if (anchorLine === undefined) return;

	const docText = sourceView.state.doc.toString();
	const docLines = docText.split("\n");
	const allGroups = findAllGroups(docLines);
	const freshFrom = allGroups.find((g) =>
		g.items.some((it) => it.startLine === anchorLine),
	);
	if (!freshFrom) return;
	const freshFromIdx = freshFrom.items.findIndex(
		(it) => it.startLine === anchorLine,
	);
	if (freshFromIdx < 0) return;

	const extract = extractItemFromText(docText, freshFrom, freshFromIdx);
	if (!extract) return;

	const insertInto = (text: string): { result: string; freshTo: Group } | null => {
		const targetGroups = findAllGroups(text.split("\n"));
		if (asChild) {
			const parentAnchor = toGroup.items[toIdx]?.startLine;
			if (parentAnchor === undefined) return null;
			const freshTo = targetGroups.find((g) =>
				g.items.some((it) => it.startLine === parentAnchor),
			);
			if (!freshTo) return null;
			const parentIdx = freshTo.items.findIndex(
				(it) => it.startLine === parentAnchor,
			);
			if (parentIdx < 0) return null;
			const result = insertAsChild(
				text,
				extract.block,
				fromGroup.indent,
				freshTo,
				parentIdx,
			);
			return result ? { result, freshTo } : null;
		}
		const targetAnchor = toGroup.items[0]!.startLine;
		const freshTo = targetGroups.find((g) =>
			g.items.some((it) => it.startLine === targetAnchor),
		);
		if (!freshTo) return null;
		const result = insertItemIntoText(
			text,
			extract.block,
			fromGroup.kind,
			freshTo,
			toIdx,
		);
		return result ? { result, freshTo } : null;
	};

	const sourceSnapshot = sourceView.state.doc.toString();
	let inserted = false;
	const targetCM = getCMFromLeaf(app, targetFile);
	if (targetCM) {
		const targetText = targetCM.state.doc.toString();
		const ins = insertInto(targetText);
		if (ins) {
			const affectedStart2 = ins.freshTo.items[0]!.startLine;
			const affectedEnd2 = ins.freshTo.items[ins.freshTo.items.length - 1]!.endLine;
			const from2 = targetCM.state.doc.line(affectedStart2 + 1).from;
			const to2 = targetCM.state.doc.line(affectedEnd2 + 1).to;
			const insertSlice = ins.result
				.split("\n")
				.slice(affectedStart2, affectedEnd2 + 1 + extract.block.length)
				.join("\n");
			targetCM.dispatch({
				changes: { from: from2, to: to2, insert: insertSlice },
			});
			inserted = true;
		}
	} else {
		await app.vault.process(targetFile, (text) => {
			const ins = insertInto(text);
			if (!ins) return text;
			inserted = true;
			return ins.result;
		});
	}

	if (!inserted) return;
	if (sourceView.state.doc.toString() !== sourceSnapshot) return;

	const affectedStart = freshFrom.items[0]!.startLine;
	const affectedEnd = freshFrom.items[freshFrom.items.length - 1]!.endLine;
	const from = sourceView.state.doc.line(affectedStart + 1).from;
	const to = sourceView.state.doc.line(affectedEnd + 1).to;
	const sourceLines = extract.text.split("\n");
	const newSlice = sourceLines
		.slice(affectedStart, affectedEnd + 1 - extract.block.length)
		.join("\n");
	sourceView.dispatch({
		changes: { from, to, insert: newSlice },
	});
}
