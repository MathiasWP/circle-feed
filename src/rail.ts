// A line of people, nearest first: your picks, then the people they follow. Drag along it, or
// tap, to choose how far out the feed reaches.

import type { Person } from './github.ts';

const FACE = 28; // width of a face
const STEP = 19; // how far apart they sit, since they overlap
const GAP = 14; // between groups

export class Rail {
  #root: HTMLElement;
  #input: HTMLInputElement;
  #groups: HTMLElement;
  #people: Person[][] = [];
  #index = 0;
  #last = 0;
  #drawn = '';
  #onChange: (index: number) => void;

  constructor(root: HTMLElement, onChange: (index: number) => void) {
    this.#root = root;
    this.#input = root.querySelector('input')!;
    this.#groups = root.querySelector('.groups')!;
    this.#onChange = onChange;
    this.#input.addEventListener('input', (event) => {
      event.stopPropagation();
      this.#choose(Number(this.#input.value));
    });
    this.#followPointer();
    new ResizeObserver(() => this.#draw()).observe(root);
  }

  /** `people[0]` are the picks. Each list after that is one step further out. */
  update(people: Person[][], index: number, label: string) {
    this.#people = people;
    this.#index = index;
    this.#last = people.length - 1;
    this.#input.max = String(this.#last);
    this.#input.value = String(index);
    this.#input.disabled = !this.#last;
    this.#input.setAttribute('aria-valuetext', label);
    this.#root.classList.toggle('single', !this.#last);

    this.#draw();
  }

  /** Shows as many faces as fit in each group, so none are cut off. */
  #draw() {
    const width = this.#root.clientWidth;
    if (!width || !this.#people.length) return;
    const widthOf = (count: number) => FACE + (count - 1) * STEP;
    const picks = this.#people[0].slice(0, 5);
    const share = (width - widthOf(picks.length)) / this.#last - GAP; // for each of the others
    const fit = Math.max(1, Math.min(5, Math.floor((share - FACE) / STEP) + 1));
    const people = [picks, ...this.#people.slice(1).map((group) => group.slice(0, fit))];

    const drawing = people.map((group) => group.map((p) => p.login).join()).join('|');
    if (drawing !== this.#drawn) {
      this.#drawn = drawing;
      this.#groups.replaceChildren(
        ...people.map((group) => {
          const box = document.createElement('div');
          for (const person of group) {
            const face = document.createElement('img');
            Object.assign(face, { src: person.avatarUrl, alt: '', draggable: false });
            box.append(face);
          }
          return box;
        }),
      );
    }
    this.#moveTo(this.#index);
  }

  /** Where each step ends, in pixels from the left. */
  #ends() {
    return [...this.#groups.children].map((group, i) => {
      const last = group.lastElementChild as HTMLElement | null;
      return i === this.#last || !last ? this.#root.clientWidth : last.offsetLeft + last.offsetWidth;
    });
  }

  #moveTo(index: number, x = this.#ends()[index] ?? 0) {
    this.#root.style.setProperty('--reach', `${x}px`);
    [...this.#groups.children].forEach((group, i) => group.classList.toggle('in', i <= index));
  }

  #choose(index: number, x?: number) {
    const isNew = index !== this.#index;
    this.#index = index;
    this.#input.value = String(index);
    this.#moveTo(index, x);
    if (isNew) this.#onChange(index);
  }

  #followPointer() {
    let startX: number | null = null;
    let isDragging = false;

    const position = (event: PointerEvent) => {
      const ends = this.#ends();
      const x = event.clientX - this.#root.getBoundingClientRect().left;
      const nearest = ends.reduce((best, end, i) => (Math.abs(end - x) < Math.abs(ends[best] - x) ? i : best), 0);
      return { nearest, x: Math.min(ends[this.#last], Math.max(ends[0], x)) };
    };
    const finish = () => {
      startX = null;
      isDragging = false;
      this.#root.classList.remove('dragging');
      this.#moveTo(this.#index);
    };

    this.#root.addEventListener('pointerdown', (event) => {
      if (!this.#last || event.button) return;
      startX = event.clientX;
      this.#root.setPointerCapture(event.pointerId);
    });
    this.#root.addEventListener('pointermove', (event) => {
      if (startX === null || (!isDragging && Math.abs(event.clientX - startX) < 5)) return;
      isDragging = true;
      this.#root.classList.add('dragging');
      const { nearest, x } = position(event);
      this.#choose(nearest, x);
    });
    this.#root.addEventListener('pointerup', (event) => {
      if (startX !== null && !isDragging) this.#choose(position(event).nearest);
      finish();
    });
    this.#root.addEventListener('pointercancel', finish); // the page scrolled instead
  }
}
