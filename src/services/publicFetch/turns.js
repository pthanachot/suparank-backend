'use strict';

/**
 * A waiting line that serves visitors in turn, not in the order of arrival:
 * one visitor's list of 75 addresses never stands in front of another
 * visitor's single page. Used for request slots and for the parse workers.
 */
class Turns {
  constructor() {
    this.lines = new Map(); // visitor -> their waiting items. The visitor whose turn is next comes first.
    this.length = 0;
  }

  push(visitor, item) {
    const line = this.lines.get(visitor);
    if (line) line.push(item);
    else this.lines.set(visitor, [item]);
    this.length += 1;
  }

  /** Takes the next item of the first visitor who may have one. That visitor goes to the back. */
  shift(may = () => true) {
    for (const [visitor, line] of this.lines) {
      if (!may(visitor)) continue;
      const item = line.shift();
      this.length -= 1;
      this.lines.delete(visitor);
      if (line.length) this.lines.set(visitor, line);
      return item;
    }
    return undefined;
  }

  /** @returns {boolean} false: it was not waiting any more */
  remove(visitor, item) {
    const line = this.lines.get(visitor);
    const i = line ? line.indexOf(item) : -1;
    if (i < 0) return false;
    line.splice(i, 1);
    this.length -= 1;
    if (!line.length) this.lines.delete(visitor);
    return true;
  }
}

module.exports = { Turns };
