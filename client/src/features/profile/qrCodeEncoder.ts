/**
 * Компактный, полностью оффлайн генератор QR-кодов стандарта ISO/IEC 18004
 * (режим Byte, уровень коррекции ошибок M, версии 1–10 — до 213 байт UTF-8).
 * Используется для безопасного отображения QR-кода ключа nsec на ПК.
 */

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  ecPerBlock: number;
  blocks: Array<[count: number, dataCodewords: number]>;
  alignment: number[];
}

// ISO/IEC 18004 Table 9 (ECC Level M) + Table E.1 (Alignment Patterns), Versions 1..10
const VERSION_SPECS_M: VersionSpec[] = [
  { version: 1, ecPerBlock: 10, blocks: [[1, 16]], alignment: [] },
  { version: 2, ecPerBlock: 16, blocks: [[1, 28]], alignment: [6, 18] },
  { version: 3, ecPerBlock: 26, blocks: [[1, 44]], alignment: [6, 22] },
  { version: 4, ecPerBlock: 18, blocks: [[2, 32]], alignment: [6, 26] },
  { version: 5, ecPerBlock: 24, blocks: [[2, 43]], alignment: [6, 30] },
  { version: 6, ecPerBlock: 16, blocks: [[4, 27]], alignment: [6, 34] },
  { version: 7, ecPerBlock: 18, blocks: [[4, 31]], alignment: [6, 22, 38] },
  {
    version: 8,
    ecPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    alignment: [6, 24, 42],
  },
  {
    version: 9,
    ecPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    alignment: [6, 26, 46],
  },
  {
    version: 10,
    ecPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    alignment: [6, 28, 50],
  },
];

// GF(256) с примитивным полиномом x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function buildRsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const root = GF_EXP[i] ?? 1;
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = (next[j] ?? 0) ^ (poly[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j] ?? 0, root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildRsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (rem[0] ?? 0);
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1] ?? 0;
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] = (rem[j] ?? 0) ^ gfMul(gen[j + 1] ?? 0, factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: VersionSpec): number {
  let sum = 0;
  for (const [count, dc] of spec.blocks) {
    sum += count * dc;
  }
  return sum;
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS_M) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= totalDataCodewords(spec) * 8) {
      return spec;
    }
  }
  throw new Error("Слишком длинные данные для QR-кода");
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const capacityBytes = totalDataCodewords(spec);
  const capacityBits = capacityBytes * 8;
  const bits: number[] = [];

  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Режим Byte (0100)
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i] ?? 0, 8);
  }

  // Terminator (до 4 нулей)
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminatorLen; i += 1) {
    bits.push(0);
  }
  // Выравнивание до байта
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(capacityBytes);
  const dataByteLen = bits.length / 8;
  for (let i = 0; i < dataByteLen; i += 1) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | (bits[i * 8 + j] ?? 0);
    }
    out[i] = b;
  }

  // Паддинг 0xEC, 0x11
  let padIdx = 0;
  for (let i = dataByteLen; i < capacityBytes; i += 1) {
    out[i] = padIdx % 2 === 0 ? 0xec : 0x11;
    padIdx += 1;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (const [count, dc] of spec.blocks) {
    for (let b = 0; b < count; b += 1) {
      const slice = data.subarray(offset, offset + dc);
      dataBlocks.push(slice);
      ecBlocks.push(computeRsRemainder(slice, spec.ecPerBlock));
      offset += dc;
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const totalLen =
    data.length + ecBlocks.length * spec.ecPerBlock;
  const result = new Uint8Array(totalLen);
  let pos = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[pos] = block[i] ?? 0;
        pos += 1;
      }
    }
  }

  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const block of ecBlocks) {
      result[pos] = block[i] ?? 0;
      pos += 1;
    }
  }

  return result;
}

function computeFormatBits(mask: number): number {
  // ECC Level M = 0b00
  const data = (0b00 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createEmptyGrid<T>(size: number, fill: T): T[][] {
  return Array.from({ length: size }, () => Array<T>(size).fill(fill));
}

function placeFunctionPatterns(
  spec: VersionSpec
): { modules: boolean[][]; isFunction: boolean[][] } {
  const size = spec.version * 4 + 17;
  const modules = createEmptyGrid(size, false);
  const isFunction = createEmptyGrid(size, false);

  const setFn = (col: number, row: number, dark: boolean) => {
    if (col < 0 || row < 0 || col >= size || row >= size) return;
    modules[row]![col] = dark;
    isFunction[row]![col] = true;
  };

  // 3 Finder Patterns + 1-module white separator
  const drawFinder = (left: number, top: number) => {
    for (let dy = -1; dy <= 7; dy += 1) {
      for (let dx = -1; dx <= 7; dx += 1) {
        const col = left + dx;
        const row = top + dy;
        if (col < 0 || row < 0 || col >= size || row >= size) continue;
        const inOuter = dx >= 0 && dx <= 6 && dy >= 0 && dy <= 6;
        const isBorder =
          inOuter && (dx === 0 || dx === 6 || dy === 0 || dy === 6);
        const isCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        setFn(col, row, isBorder || isCenter);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(size - 7, 0);
  drawFinder(0, size - 7);

  // Timing Patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFn(i, 6, dark);
    setFn(6, i, dark);
  }

  // Alignment Patterns
  for (const cy of spec.alignment) {
    for (const cx of spec.alignment) {
      if (isFunction[cy]?.[cx]) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFn(cx + dx, cy + dy, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Dark Module
  setFn(8, spec.version * 4 + 9, true);

  // Резервируем области Format Info (заполняются после выбора маски)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunction[8]![i] = true;
      isFunction[i]![8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    isFunction[8]![size - 1 - i] = true;
  }
  for (let i = 0; i < 7; i += 1) {
    isFunction[size - 1 - i]![8] = true;
  }

  // Version Info для версий >= 7
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = i % 3;
      setFn(size - 11 + b, a, dark);
      setFn(a, size - 11 + b, dark);
    }
  }

  return { modules, isFunction };
}

function writeFormatInfo(modules: boolean[][], size: number, mask: number): void {
  const fmt = computeFormatBits(mask);
  const bit = (idx: number) => ((fmt >>> idx) & 1) === 1;

  // Copy 1 (вокруг верхнего левого Finder)
  const copy1: Array<[number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const [col, row] = copy1[i]!;
    modules[row]![col] = bit(i);
  }

  // Copy 2 (справа сверху и слева снизу)
  for (let i = 0; i < 8; i += 1) {
    modules[8]![size - 1 - i] = bit(i);
  }
  for (let i = 0; i < 7; i += 1) {
    modules[size - 7 + i]![8] = bit(8 + i);
  }
}

function placeDataBits(
  modules: boolean[][],
  isFunction: boolean[][],
  codewords: Uint8Array
): void {
  const size = modules.length;
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const col = rightCol - dx;
        if (isFunction[row]![col]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          const byteVal = codewords[bitIdx >>> 3] ?? 0;
          dark = ((byteVal >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        modules[row]![col] = dark;
      }
    }
    upward = !upward;
  }
}

function shouldMaskInvert(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function evaluatePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: 5+ одинаковых подряд по горизонтали и вертикали
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r]![c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r]![c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 блоки одного цвета
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r]![c];
      if (
        modules[r]![c + 1] === color &&
        modules[r + 1]![c] === color &&
        modules[r + 1]![c + 1] === color
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: паттерн 1011101 с 4 белыми до или после
  const matchFinderLike = (line: boolean[]): number => {
    let count = 0;
    for (let i = 0; i <= line.length - 11; i += 1) {
      const a =
        line[i] &&
        !line[i + 1] &&
        line[i + 2] &&
        line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        !line[i + 7] &&
        !line[i + 8] &&
        !line[i + 9] &&
        !line[i + 10];
      const b =
        !line[i] &&
        !line[i + 1] &&
        !line[i + 2] &&
        !line[i + 3] &&
        line[i + 4] &&
        !line[i + 5] &&
        line[i + 6] &&
        line[i + 7] &&
        line[i + 8] &&
        !line[i + 9] &&
        line[i + 10];
      if (a || b) count += 40;
    }
    return count;
  };

  for (let r = 0; r < size; r += 1) {
    penalty += matchFinderLike(modules[r]!);
  }
  const colBuf = new Array<boolean>(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) {
      colBuf[r] = modules[r]![c]!;
    }
    penalty += matchFinderLike(colBuf);
  }

  // Rule 4: баланс тёмных модулей около 50%
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersion(bytes.length);
  const dataCodewords = encodeDataCodewords(bytes, spec);
  const finalCodewords = interleaveCodewords(dataCodewords, spec);

  const { modules: baseModules, isFunction } = placeFunctionPatterns(spec);
  placeDataBits(baseModules, isFunction, finalCodewords);

  const size = baseModules.length;
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) =>
        isFunction[r]![c] ? val : shouldMaskInvert(mask, r, c) ? !val : val
      )
    );
    writeFormatInfo(candidate, size, mask);
    const score = evaluatePenalty(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  // Гарантируем запись итогового Format Info для лучшей маски
  writeFormatInfo(bestModules, size, bestMask);

  return {
    version: spec.version,
    size,
    modules: bestModules,
  };
}
