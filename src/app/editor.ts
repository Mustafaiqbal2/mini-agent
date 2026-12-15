// The text being typed in the composer and where the cursor is. Moves by
// grapheme, so emoji and accented letters stay whole.

import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});

export function graphemes(text: string): string[] {
	return Array.from(segmenter.segment(text), s => s.segment);
}

export class Editor {
	value = '';
	cursor = 0;

	set(value: string): void {
		this.value = value;
		this.cursor = value.length;
	}

	insert(text: string): void {
		const clean = text
			.replace(/\r\n?/g, '\n')
			.replace(/\t/g, '    ')
			.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '');
		this.splice(this.cursor, this.cursor, clean);
	}

	backspace(): void {
		this.splice(this.before(this.cursor), this.cursor);
	}

	delete(): void {
		this.splice(this.cursor, this.after(this.cursor));
	}

	left(): void {
		this.cursor = this.before(this.cursor);
	}

	right(): void {
		this.cursor = this.after(this.cursor);
	}

	home(): void {
		this.cursor = this.lineStart();
	}

	end(): void {
		this.cursor = this.lineEnd();
	}

	/** Ctrl+U: delete back to the start of the line, or join it to the line above. */
	killLeft(): void {
		const start = this.lineStart();
		if (start === this.cursor) this.backspace();
		else this.splice(start, this.cursor);
	}

	/** Ctrl+K: delete to the end of the line, or join the next line. */
	killRight(): void {
		const end = this.lineEnd();
		if (end === this.cursor) this.delete();
		else this.splice(this.cursor, end);
	}

	wordLeft(): void {
		this.cursor = this.wordStart();
	}

	wordRight(): void {
		let i = this.cursor;
		while (i < this.value.length && /\s/.test(this.value[i]!)) i++;
		while (i < this.value.length && !/\s/.test(this.value[i]!)) i++;
		this.cursor = i;
	}

	deleteWord(): void {
		this.splice(this.wordStart(), this.cursor);
	}

	/** Moves to the line above or below at the same column. False on the first or last line. */
	vertical(direction: -1 | 1): boolean {
		const start = this.lineStart();
		const column = this.cursor - start;
		if (direction < 0) {
			if (start === 0) return false;
			const above = this.value.lastIndexOf('\n', start - 2) + 1;
			this.cursor = this.snap(Math.min(above + column, start - 1));
			return true;
		}
		const end = this.lineEnd();
		if (end === this.value.length) return false;
		const next = this.value.indexOf('\n', end + 1);
		const limit = next === -1 ? this.value.length : next;
		this.cursor = this.snap(Math.min(end + 1 + column, limit));
		return true;
	}

	/** Replaces part of the text, leaving the cursor after the new part. */
	replace(from: number, to: number, text: string): void {
		this.splice(from, to, text);
	}

	private splice(from: number, to: number, text = ''): void {
		this.value = this.value.slice(0, from) + text + this.value.slice(to);
		this.cursor = from + text.length;
	}

	private lineStart(): number {
		return this.value.lastIndexOf('\n', this.cursor - 1) + 1;
	}

	private lineEnd(): number {
		const end = this.value.indexOf('\n', this.cursor);
		return end === -1 ? this.value.length : end;
	}

	private wordStart(): number {
		let i = this.cursor;
		while (i > 0 && /\s/.test(this.value[i - 1]!)) i--;
		while (i > 0 && !/\s/.test(this.value[i - 1]!)) i--;
		return i;
	}

	private before(i: number): number {
		let last = 0;
		for (const {index} of segmenter.segment(this.value)) {
			if (index >= i) break;
			last = index;
		}
		return last;
	}

	private after(i: number): number {
		for (const {index, segment} of segmenter.segment(this.value)) {
			if (index + segment.length > i) return index + segment.length;
		}
		return this.value.length;
	}

	/** The grapheme boundary at or before `i`. */
	private snap(i: number): number {
		let last = 0;
		for (const {index} of segmenter.segment(this.value)) {
			if (index > i) break;
			last = index;
		}
		return i >= this.value.length ? this.value.length : last;
	}
}

export type Layout = {
	rows: {text: string; start: number}[];
	cursor: {row: number; column: number};
};

/**
 * Wraps the text to `width` cells the way the composer draws it, and finds the
 * cursor's row and column so the real terminal cursor can sit there.
 */
export function layout(value: string, cursor: number, width: number): Layout {
	const rows: Layout['rows'] = [];
	const at = {row: 0, column: 0};
	let row = '';
	let used = 0;
	let start = 0;
	const push = (next: number) => {
		rows.push({text: row, start});
		row = '';
		used = 0;
		start = next;
	};
	let offset = 0;
	for (const line of value.split('\n')) {
		start = offset;
		for (const {segment, index} of segmenter.segment(line)) {
			const cells = Math.max(1, stringWidth(segment));
			if (used + cells > width) push(offset + index);
			if (offset + index === cursor)
				Object.assign(at, {row: rows.length, column: used});
			row += segment;
			used += cells;
		}
		if (offset + line.length === cursor) {
			if (used >= width) push(offset + line.length);
			Object.assign(at, {row: rows.length, column: used});
		}
		push(offset + line.length + 1);
		offset += line.length + 1;
	}
	return {rows, cursor: at};
}
