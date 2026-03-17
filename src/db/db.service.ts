import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Pool, QueryResult } from 'pg';
import { Quiz } from '../bot/bot.types';

interface QuizRow {
  title: string | null;
  text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  answer: string;
}

interface QuizMetaRow {
  id: number;
  title: string;
  created_at: string;
}

interface DbUser {
  telegram_id: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
}

@Injectable()
export class DbService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbService.name);
  private pool: Pool | null = null;

  async onModuleInit(): Promise<void> {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      this.logger.warn('DATABASE_URL topilmadi. DB ishlamaydi.');
      return;
    }
    this.pool = new Pool({ connectionString: databaseUrl });
    await this.ensureSchema();
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  async saveQuiz(chatId: number, quiz: Quiz, title: string): Promise<number> {
    const pool = this.assertPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const quizResult: QueryResult<{ id: number }> = await client.query(
        `
          INSERT INTO quizzes (chat_id, title)
          VALUES ($1, $2)
          ON CONFLICT (chat_id, title)
          DO UPDATE SET created_at = NOW()
          RETURNING id
        `,
        [chatId, title],
      );
      const quizId = quizResult.rows[0]?.id;
      if (!quizId) {
        throw new Error('Quiz ID topilmadi.');
      }
      await client.query('DELETE FROM quiz_questions WHERE quiz_id = $1', [
        quizId,
      ]);

      const values: unknown[] = [];
      const placeholders: string[] = [];
      quiz.questions.forEach((q, index) => {
        const base = index * 8;
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8})`,
        );
        values.push(
          quizId,
          index,
          q.text,
          q.options.A,
          q.options.B,
          q.options.C,
          q.options.D,
          q.answer,
        );
      });

      if (values.length) {
        await client.query(
          `
            INSERT INTO quiz_questions
              (quiz_id, idx, text, option_a, option_b, option_c, option_d, answer)
            VALUES ${placeholders.join(', ')}
          `,
          values,
        );
      }

      await client.query('COMMIT');
      return quizId;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getQuizByChatId(chatId: number): Promise<Quiz | null> {
    const pool = this.assertPool();
    const result: QueryResult<QuizRow> = await pool.query(
      `
        SELECT q.id, q.title, qq.idx, qq.text, qq.option_a, qq.option_b, qq.option_c, qq.option_d, qq.answer
        FROM quizzes q
        JOIN quiz_questions qq ON qq.quiz_id = q.id
        WHERE q.chat_id = $1
        ORDER BY q.created_at DESC, qq.idx
      `,
      [chatId],
    );

    if (!result.rows.length) return null;
    const title = result.rows[0].title ?? undefined;
    const questions = result.rows.map((row: QuizRow) => ({
      text: row.text,
      options: {
        A: row.option_a,
        B: row.option_b,
        C: row.option_c,
        D: row.option_d,
      },
      answer: row.answer as 'A' | 'B' | 'C' | 'D',
    }));

    return { title, questions };
  }

  async getQuizById(chatId: number, quizId: number): Promise<Quiz | null> {
    const pool = this.assertPool();
    const result: QueryResult<QuizRow> = await pool.query(
      `
        SELECT q.id, q.title, qq.idx, qq.text, qq.option_a, qq.option_b, qq.option_c, qq.option_d, qq.answer
        FROM quizzes q
        JOIN quiz_questions qq ON qq.quiz_id = q.id
        WHERE q.chat_id = $1 AND q.id = $2
        ORDER BY qq.idx
      `,
      [chatId, quizId],
    );

    if (!result.rows.length) return null;
    const title = result.rows[0].title ?? undefined;
    const questions = result.rows.map((row: QuizRow) => ({
      text: row.text,
      options: {
        A: row.option_a,
        B: row.option_b,
        C: row.option_c,
        D: row.option_d,
      },
      answer: row.answer as 'A' | 'B' | 'C' | 'D',
    }));

    return { title, questions };
  }

  async getQuizByIdGlobal(quizId: number): Promise<Quiz | null> {
    const pool = this.assertPool();
    const result: QueryResult<QuizRow> = await pool.query(
      `
        SELECT q.id, q.title, qq.idx, qq.text, qq.option_a, qq.option_b, qq.option_c, qq.option_d, qq.answer
        FROM quizzes q
        JOIN quiz_questions qq ON qq.quiz_id = q.id
        WHERE q.id = $1
        ORDER BY qq.idx
      `,
      [quizId],
    );

    if (!result.rows.length) return null;
    const title = result.rows[0].title ?? undefined;
    const questions = result.rows.map((row) => ({
      text: row.text,
      options: {
        A: row.option_a,
        B: row.option_b,
        C: row.option_c,
        D: row.option_d,
      },
      answer: row.answer as 'A' | 'B' | 'C' | 'D',
    }));

    return { title, questions };
  }

  async getQuizByTitle(chatId: number, title: string): Promise<{ id: number; quiz: Quiz } | null> {
    const pool = this.assertPool();
    const result: QueryResult<QuizRow & { id: number }> = await pool.query(
      `
        SELECT q.id, q.title, qq.idx, qq.text, qq.option_a, qq.option_b, qq.option_c, qq.option_d, qq.answer
        FROM quizzes q
        JOIN quiz_questions qq ON qq.quiz_id = q.id
        WHERE q.chat_id = $1 AND q.title = $2
        ORDER BY qq.idx
      `,
      [chatId, title],
    );
    if (!result.rows.length) return null;
    const quizId = result.rows[0].id;
    const quiz: Quiz = {
      title: result.rows[0].title ?? undefined,
      questions: result.rows.map((row) => ({
        text: row.text,
        options: {
          A: row.option_a,
          B: row.option_b,
          C: row.option_c,
          D: row.option_d,
        },
        answer: row.answer as 'A' | 'B' | 'C' | 'D',
      })),
    };
    return { id: quizId, quiz };
  }

  async listQuizzes(chatId: number): Promise<QuizMetaRow[]> {
    const pool = this.assertPool();
    const result: QueryResult<QuizMetaRow> = await pool.query(
      `
        SELECT id, title, created_at
        FROM quizzes
        WHERE chat_id = $1
        ORDER BY created_at DESC
        LIMIT 20
      `,
      [chatId],
    );
    return result.rows;
  }

  async upsertUser(user: DbUser): Promise<number> {
    const pool = this.assertPool();
    const result: QueryResult<{ id: number }> = await pool.query(
      `
        INSERT INTO users (telegram_id, username, first_name, last_name)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (telegram_id)
        DO UPDATE SET
          username = EXCLUDED.username,
          first_name = EXCLUDED.first_name,
          last_name = EXCLUDED.last_name
        RETURNING id
      `,
      [user.telegram_id, user.username, user.first_name, user.last_name],
    );
    const row = result.rows[0];
    if (row?.id) return row.id;
    const fallback: QueryResult<{ id: number }> = await pool.query(
      `SELECT id FROM users WHERE telegram_id = $1`,
      [user.telegram_id],
    );
    if (!fallback.rows[0]?.id) {
      throw new Error('User ID topilmadi.');
    }
    return fallback.rows[0].id;
  }

  async createGroupSession(chatId: number, quizId: number): Promise<number> {
    const pool = this.assertPool();
    const result: QueryResult<{ id: number }> = await pool.query(
      `
        INSERT INTO group_sessions (chat_id, quiz_id, started_at)
        VALUES ($1, $2, NOW())
        RETURNING id
      `,
      [chatId, quizId],
    );
    return result.rows[0].id;
  }

  async finishGroupSession(sessionId: number): Promise<void> {
    const pool = this.assertPool();
    await pool.query(
      `UPDATE group_sessions SET finished_at = NOW() WHERE id = $1`,
      [sessionId],
    );
  }

  async upsertGroupParticipant(
    sessionId: number,
    userId: number,
    correct: number,
    incorrect: number,
    skipped: number,
  ): Promise<void> {
    const pool = this.assertPool();
    await pool.query(
      `
        INSERT INTO group_session_participants
          (session_id, user_id, correct, incorrect, skipped)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (session_id, user_id)
        DO UPDATE SET
          correct = EXCLUDED.correct,
          incorrect = EXCLUDED.incorrect,
          skipped = EXCLUDED.skipped
      `,
      [sessionId, userId, correct, incorrect, skipped],
    );
  }

  async saveQuizAttempt(
    quizId: number,
    userId: number,
    correct: number,
    incorrect: number,
    skipped: number,
    startedAt: Date,
    finishedAt: Date,
  ): Promise<void> {
    const pool = this.assertPool();
    await pool.query(
      `
        INSERT INTO quiz_attempts
          (quiz_id, user_id, correct, incorrect, skipped, started_at, finished_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      [quizId, userId, correct, incorrect, skipped, startedAt, finishedAt],
    );
  }

  private assertPool(): Pool {
    if (!this.pool) {
      throw new Error('DB ulanmagan. DATABASE_URL ni tekshiring.');
    }
    return this.pool;
  }

  private async ensureSchema(): Promise<void> {
    const pool = this.assertPool();
    await pool.query(`
      CREATE TABLE IF NOT EXISTS quizzes (
        id SERIAL PRIMARY KEY,
        chat_id BIGINT NOT NULL,
        title TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`UPDATE quizzes SET title = 'Quiz' WHERE title IS NULL;`);
    await pool.query(
      `ALTER TABLE quizzes ALTER COLUMN title SET NOT NULL;`,
    );
    await pool.query(
      `ALTER TABLE quizzes DROP CONSTRAINT IF EXISTS quizzes_chat_id_key;`,
    );
    await pool.query(
      `DO $$ BEGIN
         IF NOT EXISTS (
           SELECT 1
           FROM pg_constraint
           WHERE conname = 'quizzes_chat_id_title_key'
         ) THEN
           ALTER TABLE quizzes
           ADD CONSTRAINT quizzes_chat_id_title_key UNIQUE (chat_id, title);
         END IF;
       END $$;`,
    );

    await pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_questions (
        id SERIAL PRIMARY KEY,
        quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        idx INTEGER NOT NULL,
        text TEXT NOT NULL,
        option_a TEXT NOT NULL,
        option_b TEXT NOT NULL,
        option_c TEXT NOT NULL,
        option_d TEXT NOT NULL,
        answer CHAR(1) NOT NULL
      );
    `);

    await pool.query(
      'CREATE INDEX IF NOT EXISTS quiz_questions_quiz_id_idx ON quiz_questions(quiz_id);',
    );
    await pool.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS quiz_questions_quiz_id_order_idx ON quiz_questions(quiz_id, idx);',
    );

    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        telegram_id BIGINT NOT NULL UNIQUE,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS quiz_attempts (
        id SERIAL PRIMARY KEY,
        quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        correct INTEGER NOT NULL,
        incorrect INTEGER NOT NULL,
        skipped INTEGER NOT NULL,
        started_at TIMESTAMPTZ NOT NULL,
        finished_at TIMESTAMPTZ NOT NULL
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS group_sessions (
        id SERIAL PRIMARY KEY,
        chat_id BIGINT NOT NULL,
        quiz_id INTEGER NOT NULL REFERENCES quizzes(id) ON DELETE CASCADE,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS group_session_participants (
        session_id INTEGER NOT NULL REFERENCES group_sessions(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        correct INTEGER NOT NULL,
        incorrect INTEGER NOT NULL,
        skipped INTEGER NOT NULL,
        PRIMARY KEY (session_id, user_id)
      );
    `);
  }
}
