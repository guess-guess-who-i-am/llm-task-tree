// The socket owns UTF-8 decoding. Keep incomplete lines as fragments so each
// incoming character is searched once, and join only when a line is complete.
export function createLineReceiver(onLine) {
  let fragments = [];
  return {
    write(chunk) {
      let start = 0;
      for (;;) {
        const end = chunk.indexOf('\n', start);
        if (end < 0) {
          if (start < chunk.length) fragments.push(chunk.slice(start));
          return;
        }
        let line = chunk.slice(start, end);
        if (fragments.length) {
          fragments.push(line);
          line = fragments.join('');
          fragments = [];
        }
        start = end + 1;
        onLine(line);
        if (start === chunk.length) return;
      }
    },
    clear() { fragments = []; }
  };
}
