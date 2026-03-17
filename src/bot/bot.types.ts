export type QuizAnswer = 'A' | 'B' | 'C' | 'D';

export interface QuizQuestion {
  text: string;
  options: Record<QuizAnswer, string>;
  answer: QuizAnswer;
}

export interface Quiz {
  title?: string;
  questions: QuizQuestion[];
}

export interface QuizProgress {
  index: number;
  correct: number;
  incorrect: number;
  skipped: number;
  startedAt: number;
  consecutiveNoAnswer: number;
  paused: boolean;
}
