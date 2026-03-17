import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Telegraf } from 'telegraf';
import { DbService } from '../db/db.service';
import { QuizProgress, QuizQuestion } from './bot.types';
import { parseQuizFromFile } from './quiz-parser';

@Injectable()
export class BotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BotService.name);
  private bot: Telegraf | null = null;
  private progress = new Map<number, QuizProgress>();
  private userChats = new Map<number, number>();
  private userTimers = new Map<number, NodeJS.Timeout>();
  private userPollIndex = new Map<number, number>();
  private quizTimeLimits = new Map<number, number>();
  private readonly timeOptions = [15, 20, 25, 30];
  private quizShuffleAnswers = new Map<number, boolean>();
  private userSessions = new Map<number, QuizQuestion[]>();
  private chatActiveQuizId = new Map<number, number>();
  private pendingQuizTitle = new Map<number, string>();
  private userActiveQuizId = new Map<number, number>();
  private userActiveQuizTitle = new Map<number, string>();
  private userDbIds = new Map<number, number>();
  private userInfoCache = new Map<
    number,
    { first_name?: string; last_name?: string; username?: string }
  >();
  private groupLobby = new Map<
    number,
    { quizId: number; readyUsers: Set<number>; messageId: number }
  >();
  private groupSessions = new Map<
    number,
    {
      sessionId: number;
      quizId: number;
      questions: QuizQuestion[];
      index: number;
      participants: Set<number>;
      answeredUsers: Set<number>;
      scores: Map<
        number,
        { correct: number; incorrect: number; skipped: number }
      >;
      users: Map<
        number,
        { first_name?: string; last_name?: string; username?: string }
      >;
      consecutiveNoAnswer: number;
      paused: boolean;
      title: string;
      pollId?: string;
      timer?: NodeJS.Timeout;
    }
  >();
  private pollToGroup = new Map<string, number>();

  constructor(private readonly dbService: DbService) {}

  async onModuleInit(): Promise<void> {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
      this.logger.warn('TELEGRAM_BOT_TOKEN topilmadi. Bot ishga tushmadi.');
      return;
    }

    const bot = new Telegraf(token);
    this.bot = bot;

    await bot.telegram.setMyCommands([
      { command: 'newquiz', description: 'Yangi test yuklash' },
      { command: 'quizzes', description: "Testlar ro'yxati" },
      { command: 'startquiz', description: 'Testni boshlash' },
      { command: 'template', description: 'Fayl shabloni' },
      { command: 'help', description: "Qo'llanma" },
    ]);

    bot.start(async (ctx) => {
      this.cacheUserInfo(ctx.from);
      const payload = ctx.startPayload;
      const userId = ctx.from?.id;
      if (payload?.startsWith('quiz_')) {
        const quizId = Number(payload.replace('quiz_', ''));
        if (Number.isFinite(quizId)) {
          if (ctx.chat.type !== 'private') {
            await this.startGroupLobby(ctx.chat.id, quizId);
            return;
          }
          if (userId) {
            await this.startQuizForUser(userId, ctx.chat.id, quizId);
            return;
          }
        }
      }
      if (ctx.chat.type !== 'private' && userId) {
        const quizId = this.userActiveQuizId.get(userId);
        if (quizId) {
          await this.startGroupLobby(ctx.chat.id, quizId);
          return;
        }
      }
      await ctx.reply(
        [
          'Salom! Fayldan test yuklash uchun CSV/XLSX/TXT yuboring.',
          "Qo'llanadigan buyruqlar:",
          "/help - qo'llanma",
          '/template - format shabloni',
          '/startquiz - testni boshlash',
        ].join('\n'),
      );
    });

    bot.command('help', (ctx) =>
      ctx.reply(
        [
          'Fayl yuboring (CSV/XLSX/TXT).',
          'CSV/XLSX ustunlari: question, A, B, C, D, answer',
          'TXT format: Q: ..., A) ..., B) ..., C) ..., D) ..., ANSWER: B',
          'Keyin /startquiz ni yuboring.',
        ].join('\n'),
      ),
    );

    bot.command('template', (ctx) =>
      ctx.reply(
        [
          'CSV/XLSX shablon ustunlari:',
          'question | A | B | C | D | answer',
          'TXT shablon:',
          'Q: Savol matni',
          'A) Variant A',
          'B) Variant B',
          'C) Variant C',
          'D) Variant D',
          'ANSWER: A',
        ].join('\n'),
      ),
    );

    bot.command('settime', (ctx) => {
      const buttons = this.chunkButtons(
        this.timeOptions.map((sec) => ({
          text: `${sec} sekund`,
          callback_data: `time:${sec}`,
        })),
      );
      return ctx.reply('Savol uchun vaqtni tanlang:', {
        reply_markup: { inline_keyboard: buttons },
      });
    });

    bot.command('newquiz', (ctx) => {
      this.chatActiveQuizId.delete(ctx.chat.id);
      this.pendingQuizTitle.set(ctx.chat.id, '');
      return ctx.reply('Yangi test uchun fan nomini yuboring.');
    });

    bot.command('startquiz', async (ctx) => {
      this.cacheUserInfo(ctx.from);
      const userId = ctx.from?.id;
      if (!userId) return;
      try {
        let quizId = this.chatActiveQuizId.get(ctx.chat.id);
        const rawText = 'text' in ctx.message ? ctx.message.text : '';
        const titleArg = rawText?.split(' ').slice(1).join(' ').trim();
        if (titleArg) {
          const result = await this.dbService.getQuizByTitle(
            ctx.chat.id,
            titleArg,
          );
          if (!result) {
            return ctx.reply('Bunday nomdagi test topilmadi.');
          }
          quizId = result.id;
          this.chatActiveQuizId.set(ctx.chat.id, quizId);
        }

        if (!quizId) {
          return ctx.reply('Avval test tanlang: /quizzes');
        }

        return this.startQuizForUser(userId, ctx.chat.id, quizId);
      } catch (error) {
        this.logger.error(error);
        return ctx.reply('DB xatoligi. DATABASE_URL ni tekshiring.');
      }
    });

    bot.command('quizzes', async (ctx) => {
      this.cacheUserInfo(ctx.from);
      try {
        const quizzes = await this.dbService.listQuizzes(ctx.chat.id);
        if (!quizzes.length) {
          return ctx.reply("Hozircha testlar yo'q. Fayl yuboring.");
        }
        const buttons = this.chunkButtons(
          quizzes.map((item) => ({
            text: item.title,
            callback_data: `quiz:${item.id}`,
          })),
        );
        return ctx.reply('Test tanlang:', {
          reply_markup: { inline_keyboard: buttons },
        });
      } catch (error) {
        this.logger.error(error);
        return ctx.reply('DB xatoligi. DATABASE_URL ni tekshiring.');
      }
    });

    bot.on('document', async (ctx) => {
      this.cacheUserInfo(ctx.from);
      const doc = ctx.message.document;
      if (!doc) return;

      if (doc.file_size && doc.file_size > 5 * 1024 * 1024) {
        return ctx.reply('Fayl hajmi 5MB dan oshmasin.');
      }

      try {
        const link = await ctx.telegram.getFileLink(doc.file_id);
        const response = await fetch(link.href);
        const buffer = Buffer.from(await response.arrayBuffer());
        const { quiz, warnings } = parseQuizFromFile(
          doc.file_name ?? 'quiz',
          buffer,
        );
        const pendingTitle = this.pendingQuizTitle.get(ctx.chat.id);
        const title =
          (pendingTitle && pendingTitle.trim()) ||
          quiz.title?.trim() ||
          doc.file_name?.replace(/\.[^.]+$/, '') ||
          'Quiz';
        const quizId = await this.dbService.saveQuiz(ctx.chat.id, quiz, title);
        this.chatActiveQuizId.set(ctx.chat.id, quizId);
        this.quizShuffleAnswers.set(quizId, false);
        this.pendingQuizTitle.delete(ctx.chat.id);

        const warningText = warnings.length
          ? `Eslatma: ${warnings.slice(0, 3).join(' ')}`
          : 'Fayl muvaffaqiyatli yuklandi.';
        await ctx.reply(
          `${warningText}\nTest: ${title}\nSavollar soni: ${quiz.questions.length}`,
        );
        return ctx.reply('Javoblarni aralashtiraymi?', {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Aralashtirish', callback_data: 'shuffle:on' }],
              [{ text: 'Asl holat', callback_data: 'shuffle:off' }],
            ],
          },
        });
      } catch (error) {
        this.logger.error(error);
        return ctx.reply(
          "Faylni o'qishda xatolik. Formatni /template bo'yicha tekshiring.",
        );
      }
    });

    bot.on('text', async (ctx) => {
      this.cacheUserInfo(ctx.from);
      const userId = ctx.from?.id;
      if (!userId) return;
      const progress = this.progress.get(userId);
      const text = ctx.message.text.trim();

      if (!progress && this.pendingQuizTitle.has(ctx.chat.id)) {
        if (!text.startsWith('/')) {
          this.pendingQuizTitle.set(ctx.chat.id, text);
          return ctx.reply('Endi faylni yuboring.');
        }
      }

      if (!progress) return;
      if (text.startsWith('/')) return;

      return ctx.reply('Quiz poll rejimida. Javobni poll orqali bering.');
    });

    bot.on('callback_query', async (ctx) => {
      this.cacheUserInfo(ctx.from);
      if (!('data' in ctx.callbackQuery)) return;
      const data = ctx.callbackQuery.data ?? '';
      if (data.startsWith('quiz:')) {
        const chatId = ctx.chat?.id;
        if (!chatId) return;
        const quizId = Number(data.split(':')[1]);
        if (!Number.isFinite(quizId)) return;
        this.chatActiveQuizId.set(chatId, quizId);
        await ctx.answerCbQuery('Test tanlandi.').catch(() => undefined);
        await ctx.reply('/startquiz bilan boshlang.');
        return;
      }
      if (data === 'shuffle:on' || data === 'shuffle:off') {
        const chatId = ctx.chat?.id;
        if (!chatId) return;
        const enabled = data === 'shuffle:on';
        const quizId = this.chatActiveQuizId.get(chatId);
        if (quizId) {
          this.quizShuffleAnswers.set(quizId, enabled);
        }
        await ctx
          .answerCbQuery(
            enabled ? 'Javoblar aralashtiriladi' : 'Javoblar asl holatda',
          )
          .catch(() => undefined);
        await ctx.reply('Savol uchun vaqtni tanlang:', {
          reply_markup: {
            inline_keyboard: this.chunkButtons(
              this.timeOptions.map((sec) => ({
                text: `${sec} sekund`,
                callback_data: `time:${sec}`,
              })),
            ),
          },
        });
        return;
      }
      if (data === 'startquiz') {
        await ctx.answerCbQuery().catch(() => undefined);
        const userId = ctx.from?.id;
        const chatId = ctx.chat?.id;
        if (!userId || !chatId) return;
        const quizId = this.chatActiveQuizId.get(chatId);
        if (!quizId) {
          await ctx.reply('Avval test tanlang: /quizzes');
          return;
        }
        await this.startQuizForUser(userId, chatId, quizId);
        return;
      }
      if (data === 'retry') {
        const userId = ctx.from?.id;
        const chatId = ctx.chat?.id;
        if (!userId || !chatId) return;
        const quizId = this.chatActiveQuizId.get(chatId);
        if (!quizId) {
          await ctx.answerCbQuery('Avval test tanlang.').catch(() => undefined);
          return;
        }
        await ctx.answerCbQuery('Test qayta boshlandi.').catch(() => undefined);
        await this.startQuizForUser(userId, chatId, quizId);
        return;
      }
      if (data === 'continue_private') {
        const userId = ctx.from?.id;
        const chatId = ctx.chat?.id;
        if (!userId || !chatId) return;
        const progress = this.progress.get(userId);
        const sessionQuestions = this.userSessions.get(userId);
        if (!progress || !sessionQuestions) return;
        progress.paused = false;
        progress.consecutiveNoAnswer = 0;
        await ctx.answerCbQuery('Davom etiladi.').catch(() => undefined);
        if (progress.index >= sessionQuestions.length) {
          await this.finishQuiz(userId, chatId, sessionQuestions.length);
          return;
        }
        await this.sendNextPoll(
          userId,
          chatId,
          sessionQuestions[progress.index],
          progress.index,
          sessionQuestions.length,
        );
        return;
      }
      if (data.startsWith('group_ready:')) {
        const chatId = ctx.chat?.id;
        const userId = ctx.from?.id;
        if (!chatId || !userId) return;
        const quizId = Number(data.split(':')[1]);
        if (!Number.isFinite(quizId)) return;
        await this.ensureDbUserId(userId).catch(() => undefined);
        const lobby = this.groupLobby.get(chatId);
        if (!lobby || lobby.quizId !== quizId) {
          await this.startGroupLobby(chatId, quizId, userId);
          await ctx.answerCbQuery('Tayyor.').catch(() => undefined);
          return;
        }
        lobby.readyUsers.add(userId);
        await ctx.answerCbQuery('Tayyor.').catch(() => undefined);
        const readyCount = lobby.readyUsers.size;
        await this.bot?.telegram
          .editMessageText(
            chatId,
            lobby.messageId,
            undefined,
            `Test boshlash uchun tayyorman tugmasini bosing.\nTayyorlar: ${readyCount}/2`,
            {
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: 'Men tayyorman',
                      callback_data: `group_ready:${quizId}`,
                    },
                  ],
                ],
              },
            },
          )
          .catch(() => undefined);
        if (readyCount >= 2) {
          await this.startGroupQuiz(chatId, quizId, lobby.readyUsers);
        }
        return;
      }
      if (data === 'group_continue') {
        const chatId = ctx.chat?.id;
        if (!chatId) return;
        const session = this.groupSessions.get(chatId);
        if (!session) {
          await ctx.answerCbQuery('Sessiya topilmadi.').catch(() => undefined);
          return;
        }
        session.paused = false;
        await ctx.answerCbQuery('Davom etiladi.').catch(() => undefined);
        await this.advanceGroupToNext(chatId);
        return;
      }
      if (!data.startsWith('time:')) return;
      const value = Number(data.split(':')[1]);
      if (!this.timeOptions.includes(value)) {
        await ctx.answerCbQuery("Noto'g'ri qiymat.").catch(() => undefined);
        return;
      }
      const chatId = ctx.chat?.id;
      const quizIdForTime = chatId
        ? this.chatActiveQuizId.get(chatId)
        : undefined;
      if (quizIdForTime) {
        this.quizTimeLimits.set(quizIdForTime, value);
      }
      await ctx.answerCbQuery(`Vaqt ${value} sekund`).catch(() => undefined);
      const keyboard: Array<
        Array<
          | { text: string; callback_data: string }
          | { text: string; url: string }
        >
      > = [[{ text: 'Testni boshlash', callback_data: 'startquiz' }]];
      const username = process.env.TELEGRAM_BOT_USERNAME;
      const quizIdForLink = chatId
        ? this.chatActiveQuizId.get(chatId)
        : undefined;
      if (username && quizIdForLink) {
        keyboard.push([
          {
            text: 'Guruhda testni boshlash',
            url: `https://t.me/${username}?startgroup=quiz_${quizIdForLink}`,
          },
        ]);
      }
      await ctx.reply('Testni boshlash:', {
        reply_markup: { inline_keyboard: keyboard },
      });
      return;
    });

    bot.on('poll_answer', async (ctx) => {
      const groupChatId = this.pollToGroup.get(ctx.pollAnswer.poll_id);
      if (groupChatId) {
        const user = ctx.pollAnswer.user;
        if (!user) return;
        this.cacheUserInfo(user);
        await this.handleGroupPollAnswer(
          ctx.pollAnswer.poll_id,
          user.id,
          ctx.pollAnswer.option_ids[0],
          {
            first_name: user.first_name,
            last_name: user.last_name,
            username: user.username,
          },
        );
        return;
      }
      const user = ctx.pollAnswer.user;
      if (!user) return;
      this.cacheUserInfo(user);
      const userId = user.id;
      const progress = this.progress.get(userId);
      if (!progress) return;

      const chatId = this.userChats.get(userId);
      if (!chatId) {
        this.progress.delete(userId);
        return;
      }

      const sessionQuestions = this.userSessions.get(userId);
      if (!sessionQuestions) {
        this.progress.delete(userId);
        return;
      }

      const currentQuestion = sessionQuestions[progress.index];
      const chosenIndex = ctx.pollAnswer.option_ids[0];
      if (typeof chosenIndex !== 'number') return;

      const sentIndex = this.userPollIndex.get(userId);
      if (sentIndex !== progress.index) return;

      const activeTimer = this.userTimers.get(userId);
      if (activeTimer) {
        clearTimeout(activeTimer);
        this.userTimers.delete(userId);
      }

      const correctIndex = this.answerToIndex(currentQuestion.answer);
      if (chosenIndex === correctIndex) {
        progress.correct += 1;
      } else {
        progress.incorrect += 1;
      }
      progress.consecutiveNoAnswer = 0;

      progress.index += 1;
      if (progress.index >= sessionQuestions.length) {
        await this.finishQuiz(userId, chatId, sessionQuestions.length);
        return;
      }

      await this.sendNextPoll(
        userId,
        chatId,
        sessionQuestions[progress.index],
        progress.index,
        sessionQuestions.length,
      );
    });

    await bot.launch();
    this.logger.log('Telegram bot ishga tushdi.');
  }

  onModuleDestroy(): void {
    this.bot?.stop();
  }

  private async sendNextPoll(
    userId: number,
    chatId: number,
    question: QuizQuestion,
    index: number,
    total: number,
  ) {
    if (!this.bot) return;
    const options = this.normalizePollOptions([
      question.options.A,
      question.options.B,
      question.options.C,
      question.options.D,
    ]);
    const correctOptionId = this.answerToIndex(question.answer);
    const quizId = this.userActiveQuizId.get(userId);
    const timeLimit = quizId ? this.quizTimeLimits.get(quizId) : undefined;
    const extra = {
      type: 'quiz',
      correct_option_id: correctOptionId,
      is_anonymous: false,
      open_period: timeLimit ?? 20,
    } as const;
    await this.bot.telegram.sendPoll(
      chatId,
      this.normalizePollQuestion(`[${index + 1}/${total}] ${question.text}`),
      options,
      extra,
    );

    const actualTime = timeLimit ?? 20;
    this.userPollIndex.set(userId, index);
    const existing = this.userTimers.get(userId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      void this.advanceOnTimeout(userId, chatId);
    }, actualTime * 1000);
    this.userTimers.set(userId, timer);
  }

  private async advanceOnTimeout(userId: number, chatId: number) {
    const progress = this.progress.get(userId);
    if (!progress) return;
    if (progress.paused) return;
    if (this.userPollIndex.get(userId) !== progress.index) return;

    const sessionQuestions = this.userSessions.get(userId);
    if (!sessionQuestions) return;

    progress.skipped += 1;
    progress.consecutiveNoAnswer += 1;
    progress.index += 1;
    if (progress.consecutiveNoAnswer >= 2) {
      progress.paused = true;
      this.clearUserTimers(userId);
      await this.bot?.telegram.sendMessage(
        chatId,
        "Test to'xtatildi. Davom etish uchun tugmani bosing.",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Davom etish', callback_data: 'continue_private' }],
            ],
          },
        },
      );
      return;
    }
    if (progress.index >= sessionQuestions.length) {
      await this.finishQuiz(userId, chatId, sessionQuestions.length);
      return;
    }

    await this.sendNextPoll(
      userId,
      chatId,
      sessionQuestions[progress.index],
      progress.index,
      sessionQuestions.length,
    );
  }

  private answerToIndex(answer: 'A' | 'B' | 'C' | 'D'): number {
    switch (answer) {
      case 'A':
        return 0;
      case 'B':
        return 1;
      case 'C':
        return 2;
      case 'D':
        return 3;
      default:
        return 0;
    }
  }

  private clearUserTimers(userId: number) {
    const activeTimer = this.userTimers.get(userId);
    if (activeTimer) {
      clearTimeout(activeTimer);
      this.userTimers.delete(userId);
    }
    this.userPollIndex.delete(userId);
  }

  private cacheUserInfo(user?: {
    id: number;
    first_name?: string;
    last_name?: string;
    username?: string;
  }) {
    if (!user) return;
    this.userInfoCache.set(user.id, {
      first_name: user.first_name,
      last_name: user.last_name,
      username: user.username,
    });
  }

  private async ensureDbUserId(telegramId: number): Promise<number> {
    const existing = this.userDbIds.get(telegramId);
    if (existing) return existing;
    const info = this.userInfoCache.get(telegramId);
    const dbId = await this.dbService.upsertUser({
      telegram_id: telegramId,
      username: info?.username ?? null,
      first_name: info?.first_name ?? null,
      last_name: info?.last_name ?? null,
    });
    this.userDbIds.set(telegramId, dbId);
    return dbId;
  }

  private async startQuizForUser(
    userId: number,
    chatId: number,
    quizId: number,
  ) {
    const quiz = await this.dbService.getQuizById(chatId, quizId);
    if (!quiz) {
      await this.bot?.telegram.sendMessage(
        chatId,
        'Avval test tanlang: /quizzes',
      );
      return;
    }
    this.clearUserTimers(userId);
    const sessionQuestions = this.buildSessionQuestions(quizId, quiz);
    this.userSessions.set(userId, sessionQuestions);
    this.userActiveQuizId.set(userId, quizId);
    this.userActiveQuizTitle.set(userId, quiz.title ?? 'Test');
    this.progress.set(userId, {
      index: 0,
      correct: 0,
      incorrect: 0,
      skipped: 0,
      startedAt: Date.now(),
      consecutiveNoAnswer: 0,
      paused: false,
    });
    this.userChats.set(userId, chatId);
    await this.sendNextPoll(
      userId,
      chatId,
      sessionQuestions[0],
      0,
      sessionQuestions.length,
    );
  }

  private async startGroupLobby(
    chatId: number,
    quizId: number,
    initialUserId?: number,
  ) {
    const quiz = await this.dbService.getQuizByIdGlobal(quizId);
    if (!quiz) {
      await this.bot?.telegram.sendMessage(chatId, 'Test topilmadi.');
      return;
    }
    this.chatActiveQuizId.set(chatId, quizId);
    const readyUsers = new Set<number>();
    if (initialUserId) readyUsers.add(initialUserId);
    const readyCount = readyUsers.size;
    const message = await this.bot?.telegram.sendMessage(
      chatId,
      `Test boshlash uchun tayyorman tugmasini bosing.\nTayyorlar: ${readyCount}/2`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Men tayyorman', callback_data: `group_ready:${quizId}` }],
          ],
        },
      },
    );
    if (message) {
      this.groupLobby.set(chatId, {
        quizId,
        readyUsers,
        messageId: message.message_id,
      });
    }
  }

  private async startGroupQuiz(
    chatId: number,
    quizId: number,
    readyUsers: Set<number>,
  ) {
    const quiz = await this.dbService.getQuizByIdGlobal(quizId);
    if (!quiz) {
      await this.bot?.telegram.sendMessage(chatId, 'Test topilmadi.');
      return;
    }
    this.groupLobby.delete(chatId);
    const questions = this.buildSessionQuestions(quizId, quiz);
    const scores = new Map<
      number,
      { correct: number; incorrect: number; skipped: number }
    >();
    const users = new Map<
      number,
      { first_name?: string; last_name?: string; username?: string }
    >();
    readyUsers.forEach((id) => {
      scores.set(id, { correct: 0, incorrect: 0, skipped: 0 });
    });
    const sessionId = await this.dbService.createGroupSession(chatId, quizId);
    this.groupSessions.set(chatId, {
      sessionId,
      quizId,
      questions,
      index: 0,
      participants: new Set(readyUsers),
      answeredUsers: new Set(),
      scores,
      users,
      consecutiveNoAnswer: 0,
      paused: false,
      title: quiz.title ?? 'Test',
    });
    await this.sendGroupPoll(chatId);
  }

  private async sendGroupPoll(chatId: number) {
    const session = this.groupSessions.get(chatId);
    if (!session || !this.bot) return;
    const question = session.questions[session.index];
    const options = this.normalizePollOptions([
      question.options.A,
      question.options.B,
      question.options.C,
      question.options.D,
    ]);
    const correctOptionId = this.answerToIndex(question.answer);
    const timeLimit = this.quizTimeLimits.get(session.quizId) ?? 20;
    const extra = {
      type: 'quiz',
      correct_option_id: correctOptionId,
      is_anonymous: false,
      open_period: timeLimit,
    } as const;
    const message = await this.bot.telegram.sendPoll(
      chatId,
      this.normalizePollQuestion(
        `[${session.index + 1}/${session.questions.length}] ${question.text}`,
      ),
      options,
      extra,
    );
    if (message?.poll?.id) {
      if (session.pollId) {
        this.pollToGroup.delete(session.pollId);
      }
      session.pollId = message.poll.id;
      this.pollToGroup.set(message.poll.id, chatId);
    }
    session.answeredUsers.clear();
    if (session.timer) clearTimeout(session.timer);
    const actualTime = timeLimit;
    session.timer = setTimeout(() => {
      void this.advanceGroupOnTimeout(chatId);
    }, actualTime * 1000);
  }

  private async handleGroupPollAnswer(
    pollId: string,
    userId: number,
    optionId: number | undefined,
    userInfo: { first_name?: string; last_name?: string; username?: string },
  ) {
    const chatId = this.pollToGroup.get(pollId);
    if (!chatId) return;
    const session = this.groupSessions.get(chatId);
    if (!session || session.pollId !== pollId) return;
    if (!session.participants.has(userId)) {
      session.participants.add(userId);
      if (!session.scores.has(userId)) {
        session.scores.set(userId, {
          correct: 0,
          incorrect: 0,
          skipped: session.index,
        });
      }
    }
    if (session.answeredUsers.has(userId)) return;
    if (typeof optionId !== 'number') return;

    session.users.set(userId, userInfo);
    await this.ensureDbUserId(userId).catch(() => undefined);
    session.consecutiveNoAnswer = 0;

    const question = session.questions[session.index];
    const correctIndex = this.answerToIndex(question.answer);
    const score = session.scores.get(userId);
    if (score) {
      if (optionId === correctIndex) {
        score.correct += 1;
      } else {
        score.incorrect += 1;
      }
    }
    session.answeredUsers.add(userId);
    // Hamma javob bergan bo'lsa ham vaqt tugashini kutamiz.
  }

  private async advanceGroupOnTimeout(chatId: number) {
    const session = this.groupSessions.get(chatId);
    if (!session) return;
    if (session.paused) return;

    let pauseAfter = false;
    if (session.answeredUsers.size === 0) {
      session.consecutiveNoAnswer += 1;
      if (session.consecutiveNoAnswer >= 2) {
        pauseAfter = true;
      }
    }

    session.participants.forEach((userId) => {
      if (!session.answeredUsers.has(userId)) {
        const score = session.scores.get(userId);
        if (score) score.skipped += 1;
      }
    });

    if (pauseAfter) {
      session.paused = true;
      if (session.timer) {
        clearTimeout(session.timer);
        session.timer = undefined;
      }
      await this.bot?.telegram.sendMessage(
        chatId,
        "Test to'xtatildi. Davom etish uchun tugmani bosing.",
        {
          reply_markup: {
            inline_keyboard: [
              [{ text: 'Davom etish', callback_data: 'group_continue' }],
            ],
          },
        },
      );
      return;
    }
    await this.advanceGroupToNext(chatId);
  }

  private async advanceGroupToNext(chatId: number) {
    const session = this.groupSessions.get(chatId);
    if (!session) return;
    if (session.paused) return;
    session.index += 1;
    if (session.index >= session.questions.length) {
      if (session.pollId) {
        this.pollToGroup.delete(session.pollId);
      }
      await this.persistGroupResults(session);
      const ranking = this.buildGroupRanking(session);
      const quizId = session.quizId;
      this.groupSessions.delete(chatId);
      await this.bot?.telegram.sendMessage(chatId, ranking, {
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: 'Yana testni boshlash',
                callback_data: `group_ready:${quizId}`,
              },
            ],
          ],
        },
      });
      return;
    }
    await this.sendGroupPoll(chatId);
  }

  private buildGroupRanking(session: {
    participants: Set<number>;
    scores: Map<
      number,
      { correct: number; incorrect: number; skipped: number }
    >;
    users: Map<
      number,
      { first_name?: string; last_name?: string; username?: string }
    >;
  }) {
    const rows = Array.from(session.participants).map((userId) => {
      const score = session.scores.get(userId) ?? {
        correct: 0,
        incorrect: 0,
        skipped: 0,
      };
      const user = session.users.get(userId);
      const name = this.formatUserName(userId, user);
      return { userId, name, ...score };
    });

    rows.sort((a, b) => {
      if (b.correct !== a.correct) return b.correct - a.correct;
      if (a.incorrect !== b.incorrect) return a.incorrect - b.incorrect;
      return a.skipped - b.skipped;
    });

    const lines = ['Test yakunlandi!', '', 'Reyting:'];
    rows.forEach((row, index) => {
      lines.push(
        `${index + 1}. ${row.name} - ${row.correct} tog'ri, ${row.incorrect} xato, ${row.skipped} tashlab`,
      );
    });
    return lines.join('\n');
  }

  private async persistGroupResults(session: {
    sessionId: number;
    participants: Set<number>;
    scores: Map<
      number,
      { correct: number; incorrect: number; skipped: number }
    >;
  }) {
    for (const telegramId of session.participants) {
      const dbUserId = await this.ensureDbUserId(telegramId);
      const score = session.scores.get(telegramId) ?? {
        correct: 0,
        incorrect: 0,
        skipped: 0,
      };
      await this.dbService.upsertGroupParticipant(
        session.sessionId,
        dbUserId,
        score.correct,
        score.incorrect,
        score.skipped,
      );
    }
    await this.dbService.finishGroupSession(session.sessionId);
  }

  private formatUserName(
    userId: number,
    user?: { first_name?: string; last_name?: string; username?: string },
  ) {
    const effective = user ?? this.userInfoCache.get(userId);
    if (!effective) return `User ${userId}`;
    if (effective.username) return `@${effective.username}`;
    const parts = [effective.first_name, effective.last_name].filter(Boolean);
    if (parts.length) return parts.join(' ');
    return `User ${userId}`;
  }

  private normalizePollOptions(options: string[]) {
    return options.map((option) => this.truncateText(option, 100));
  }

  private normalizePollQuestion(text: string) {
    return this.truncateText(text, 300);
  }

  private truncateText(text: string, max: number) {
    const trimmed = text.trim();
    if (trimmed.length <= max) return trimmed;
    return `${trimmed.slice(0, max - 1)}…`;
  }

  private chunkButtons<T>(buttons: T[], perRow = 2): T[][] {
    const rows: T[][] = [];
    for (let i = 0; i < buttons.length; i += perRow) {
      rows.push(buttons.slice(i, i + perRow));
    }
    return rows;
  }

  private async finishQuiz(userId: number, chatId: number, total: number) {
    const progress = this.progress.get(userId);
    if (!progress) return;

    this.progress.delete(userId);
    this.userSessions.delete(userId);
    const quizId = this.userActiveQuizId.get(userId);
    this.userActiveQuizId.delete(userId);
    this.userActiveQuizTitle.delete(userId);
    this.clearUserTimers(userId);

    const answered = progress.correct + progress.incorrect;
    const spentSeconds = Math.max(
      0,
      Math.round((Date.now() - progress.startedAt) / 1000),
    );

    const lines = [
      'Test yakunlandi!',
      '',
      `Siz ${answered} ta savolga javob berdingiz:`,
      `Tog'ri - ${progress.correct}`,
      `Xato - ${progress.incorrect}`,
      `Tashlab ketilgan - ${progress.skipped}`,
      `Vaqt - ${spentSeconds} soniya`,
    ];

    if (quizId) {
      const dbUserId = await this.ensureDbUserId(userId);
      await this.dbService.saveQuizAttempt(
        quizId,
        dbUserId,
        progress.correct,
        progress.incorrect,
        progress.skipped,
        new Date(progress.startedAt),
        new Date(),
      );
    }

    const keyboard: Array<
      Array<
        { text: string; callback_data: string } | { text: string; url: string }
      >
    > = [[{ text: 'Qaytadan urinish', callback_data: 'retry' }]];

    const username = process.env.TELEGRAM_BOT_USERNAME;
    if (username && quizId) {
      keyboard.push([
        {
          text: 'Guruhda testni boshlash',
          url: `https://t.me/${username}?startgroup=quiz_${quizId}`,
        },
      ]);
      keyboard.push([
        {
          text: 'Testni ulashish',
          url: `https://t.me/share/url?url=https://t.me/${username}`,
        },
      ]);
    }

    await this.bot?.telegram.sendMessage(chatId, lines.join('\n'), {
      reply_markup: { inline_keyboard: keyboard },
    });
  }

  private buildSessionQuestions(
    quizId: number,
    quiz: { questions: QuizQuestion[] },
  ) {
    const shuffle = this.quizShuffleAnswers.get(quizId) ?? false;
    if (!shuffle) return quiz.questions;
    return quiz.questions.map((question) =>
      this.shuffleQuestionOptions(question),
    );
  }

  private shuffleQuestionOptions(question: QuizQuestion): QuizQuestion {
    const entries: Array<{ key: 'A' | 'B' | 'C' | 'D'; value: string }> = [
      { key: 'A', value: question.options.A },
      { key: 'B', value: question.options.B },
      { key: 'C', value: question.options.C },
      { key: 'D', value: question.options.D },
    ];
    for (let i = entries.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      const temp = entries[i];
      entries[i] = entries[j];
      entries[j] = temp;
    }
    const newOptions = {
      A: entries[0].value,
      B: entries[1].value,
      C: entries[2].value,
      D: entries[3].value,
    };
    const correctEntry = entries.find((entry) => entry.key === question.answer);
    let newAnswer: 'A' | 'B' | 'C' | 'D' = 'A';
    if (correctEntry) {
      const newIndex = entries.indexOf(correctEntry);
      newAnswer = (['A', 'B', 'C', 'D'] as const)[newIndex];
    }
    return {
      text: question.text,
      options: newOptions,
      answer: newAnswer,
    };
  }
}
