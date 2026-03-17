import { Quiz, QuizAnswer, QuizQuestion } from './bot.types';
import * as xlsx from 'xlsx';
import { parse as parseCsv } from 'csv-parse/sync';

interface ParseResult {
  quiz: Quiz;
  warnings: string[];
}

const ANSWER_MAP: Record<string, QuizAnswer> = {
  a: 'A',
  b: 'B',
  c: 'C',
  d: 'D',
  '1': 'A',
  '2': 'B',
  '3': 'C',
  '4': 'D',
};

export function parseQuizFromFile(
  filename: string,
  buffer: Buffer,
): ParseResult {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.csv')) {
    return parseFromRows(parseCsvRows(buffer.toString('utf8')));
  }
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    return parseFromRows(parseXlsxRows(buffer));
  }
  if (lower.endsWith('.txt')) {
    return parseFromTxt(buffer.toString('utf8'));
  }
  throw new Error('Faqat CSV, XLSX yoki TXT formatlari qo‘llanadi.');
}

function parseCsvRows(content: string): string[][] {
  const rows = parseCsv(content, {
    skip_empty_lines: true,
    trim: true,
  });
  return rows as string[][];
}

function parseXlsxRows(buffer: Buffer): string[][] {
  const workbook = xlsx.read(buffer, { type: 'buffer' });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) return [];
  const sheet = workbook.Sheets[firstSheetName];
  const rows = xlsx.utils.sheet_to_json(sheet, {
    header: 1,
    raw: false,
    blankrows: false,
  }) as string[][];
  return rows.map((row) => row.map((cell) => `${cell ?? ''}`.trim()));
}

function parseFromRows(rows: string[][]): ParseResult {
  if (!rows.length) {
    throw new Error('Faylda ma’lumot topilmadi.');
  }

  const header = rows[0].map((cell) => cell.toString().trim().toLowerCase());
  const headerMap = mapHeader(header);
  const startIndex = headerMap ? 1 : 0;
  const warnings: string[] = [];
  const questions: QuizQuestion[] = [];

  for (let i = startIndex; i < rows.length; i += 1) {
    const row = rows[i] ?? [];
    const question = headerMap
      ? readRowWithHeader(row, headerMap)
      : readRowByIndex(row);
    if (!question) {
      warnings.push(`Qator ${i + 1}: format noto‘g‘ri yoki to‘liq emas.`);
      continue;
    }
    questions.push(question);
  }

  if (!questions.length) {
    throw new Error('Yaroqli savollar topilmadi.');
  }

  return { quiz: { questions }, warnings };
}

function mapHeader(header: string[]): Record<string, number> | null {
  const questionIndex = header.indexOf('question');
  const aIndex = header.indexOf('a');
  const bIndex = header.indexOf('b');
  const cIndex = header.indexOf('c');
  const dIndex = header.indexOf('d');
  const answerIndex =
    header.indexOf('answer') >= 0
      ? header.indexOf('answer')
      : header.indexOf('correct');

  const hasHeader =
    questionIndex >= 0 &&
    aIndex >= 0 &&
    bIndex >= 0 &&
    cIndex >= 0 &&
    dIndex >= 0 &&
    answerIndex >= 0;
  if (!hasHeader) return null;

  return {
    question: questionIndex,
    a: aIndex,
    b: bIndex,
    c: cIndex,
    d: dIndex,
    answer: answerIndex,
  };
}

function readRowWithHeader(
  row: string[],
  map: Record<string, number>,
): QuizQuestion | null {
  const text = getCell(row, map.question);
  const a = getCell(row, map.a);
  const b = getCell(row, map.b);
  const c = getCell(row, map.c);
  const d = getCell(row, map.d);
  const answerRaw = getCell(row, map.answer);

  return buildQuestion(text, a, b, c, d, answerRaw);
}

function readRowByIndex(row: string[]): QuizQuestion | null {
  const [text, a, b, c, d, answerRaw] = row;
  return buildQuestion(text, a, b, c, d, answerRaw);
}

function buildQuestion(
  text: string,
  a: string,
  b: string,
  c: string,
  d: string,
  answerRaw: string,
): QuizQuestion | null {
  const answer = normalizeAnswer(answerRaw);
  if (!text || !a || !b || !c || !d || !answer) return null;
  return {
    text: text.trim(),
    options: {
      A: a.trim(),
      B: b.trim(),
      C: c.trim(),
      D: d.trim(),
    },
    answer,
  };
}

function normalizeAnswer(value: string): QuizAnswer | null {
  if (!value) return null;
  const key = value.toString().trim().toLowerCase();
  return ANSWER_MAP[key] ?? null;
}

function getCell(row: string[], index: number): string {
  return (row[index] ?? '').toString().trim();
}

function parseFromTxt(content: string): ParseResult {
  const lines = content.split(/\r?\n/);
  const warnings: string[] = [];
  const questions: QuizQuestion[] = [];

  let currentText = '';
  let options: Partial<Record<QuizAnswer, string>> = {};
  let answer: QuizAnswer | null = null;
  let lineNumber = 0;

  const flush = () => {
    if (!currentText && !Object.keys(options).length && !answer) return;
    const question = buildQuestion(
      currentText,
      options.A ?? '',
      options.B ?? '',
      options.C ?? '',
      options.D ?? '',
      answer ?? '',
    );
    if (!question) {
      warnings.push(`Qator ${lineNumber}: format noto‘g‘ri yoki to‘liq emas.`);
    } else {
      questions.push(question);
    }
    currentText = '';
    options = {};
    answer = null;
  };

  for (const rawLine of lines) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }

    if (/^q(uestion)?:/i.test(line)) {
      currentText = line.split(/:/, 2)[1]?.trim() ?? '';
      continue;
    }

    const optionMatch = line.match(/^([ABCD])[\).:\-]\s*(.+)$/i);
    if (optionMatch) {
      const key = optionMatch[1].toUpperCase() as QuizAnswer;
      options[key] = optionMatch[2].trim();
      continue;
    }

    if (/^answer:/i.test(line) || /^ans:/i.test(line)) {
      const rawAnswer = line.split(/:/, 2)[1]?.trim() ?? '';
      answer = normalizeAnswer(rawAnswer);
      continue;
    }

    if (!currentText) {
      currentText = line;
    } else {
      currentText = `${currentText} ${line}`;
    }
  }

  flush();

  if (!questions.length) {
    throw new Error('Yaroqli savollar topilmadi.');
  }

  return { quiz: { questions }, warnings };
}
