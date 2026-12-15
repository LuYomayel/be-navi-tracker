import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { VocabService, WordFilter } from './vocab.service';
import { VocabAiService } from './vocab-ai.service';
import { VocabSpeechService } from './vocab-speech.service';

/** base64 de Float32 little-endian (PCM mono 16 kHz) → muestras. */
export function decodePcm(base64: unknown): Float32Array {
  if (typeof base64 !== 'string' || !base64) {
    throw new BadRequestException('Falta el audio');
  }
  const buf = Buffer.from(base64.replace(/^data:.*?;base64,/, ''), 'base64');
  const usable = buf.length - (buf.length % 4);
  if (!usable) throw new BadRequestException('El audio esta vacio');
  // Copia a un buffer propio: el de Node puede no estar alineado a 4 bytes.
  const samples = new Float32Array(usable / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = buf.readFloatLE(i * 4);
  return samples;
}

@Controller('vocab')
@UseGuards(JwtAuthGuard)
export class VocabController {
  constructor(
    private readonly vocab: VocabService,
    private readonly ai: VocabAiService,
    private readonly speech: VocabSpeechService,
  ) {}

  /** Todo lo que la pantalla necesita al abrir, en un solo pedido. */
  @Get('today')
  async today(@Req() req: any) {
    const userId = req.user.userId;
    const [due, yesterday, nextClass, challenge, stats, settings] =
      await Promise.all([
        this.vocab.dueToday(userId),
        this.vocab.wordsOfDay(userId),
        this.vocab.prepareClass(userId),
        this.vocab.weeklyChallenge(userId),
        this.vocab.stats(userId),
        this.vocab.getSettings(userId),
      ]);
    return {
      success: true,
      data: { due, yesterday, nextClass, challenge, stats, settings },
    };
  }

  @Get('words')
  async list(
    @Query('filter') filter: WordFilter,
    @Query('search') search: string,
    @Query('classDate') classDate: string,
    @Req() req: any,
  ) {
    return {
      success: true,
      data: await this.vocab.list(req.user.userId, {
        filter,
        search,
        classDate,
      }),
    };
  }

  @Post('words')
  async add(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.addWord(req.user.userId, body),
    };
  }

  @Put('words/:id')
  async update(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.updateWord(req.user.userId, id, body),
    };
  }

  @Delete('words/:id')
  async remove(@Param('id') id: string, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.deleteWord(req.user.userId, id),
    };
  }

  @Get('due')
  async due(@Req() req: any) {
    return { success: true, data: await this.vocab.dueToday(req.user.userId) };
  }

  @Post('words/:id/review')
  async review(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.answerReview(req.user.userId, id, body?.result),
    };
  }

  @Post('words/:id/used')
  async used(@Param('id') id: string, @Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.markUsed(req.user.userId, [id], body || {}),
    };
  }

  @Get('words/:id/usages')
  async usages(@Param('id') id: string, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.usages(req.user.userId, id),
    };
  }

  @Get('day')
  async day(@Query('date') date: string, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.wordsOfDay(req.user.userId, date),
    };
  }

  @Get('class')
  async classPrep(@Query('date') date: string, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.prepareClass(req.user.userId, date),
    };
  }

  /** Guarda las palabras elegidas para una clase, con sus frases y audio. */
  @Post('class')
  async saveClass(@Body() body: any, @Req() req: any) {
    const words = Array.isArray(body?.words) ? body.words : [];
    if (!words.length) throw new BadRequestException('Faltan las palabras');
    const saved = [];
    for (const w of words.slice(0, 30)) {
      const r = await this.vocab.addWord(req.user.userId, {
        term: w?.term,
        kind: w?.kind,
        sourcePhrase: w?.phrase ?? w?.sourcePhrase,
        meaning: w?.meaning,
        sentences: w?.sentences,
        source: body?.source ?? w?.source,
        classDate: body?.classDate ?? null,
      });
      saved.push(r.word);
    }
    return { success: true, data: saved };
  }

  @Get('challenge')
  async challenge(@Req() req: any) {
    return {
      success: true,
      data: await this.vocab.weeklyChallenge(req.user.userId),
    };
  }

  @Put('challenge')
  async challengeTopic(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.weeklyChallenge(req.user.userId, {
        topic: body?.topic,
      }),
    };
  }

  @Post('challenge/complete')
  async challengeDone(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.completeChallenge(req.user.userId, {
        usedWords: Array.isArray(body?.usedWords) ? body.usedWords : [],
        notes: body?.notes,
      }),
    };
  }

  /** Desafio grabado: transcribe, dice que palabras uso y que sonaria mas natural. */
  @Post('challenge/audio')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async challengeAudio(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.speech.challengeFromAudio(req.user.userId, {
        audio: body?.audio,
        mime: body?.mime,
      }),
    };
  }

  /** Nota de voz despues de clase: marca como uso real lo que cuenta que uso. */
  @Post('voice-note')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async voiceNote(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.speech.voiceNote(req.user.userId, {
        audio: body?.audio,
        mime: body?.mime,
        context: body?.context,
      }),
    };
  }

  @Get('stats')
  async stats(@Req() req: any) {
    return { success: true, data: await this.vocab.stats(req.user.userId) };
  }

  @Get('settings')
  async settings(@Req() req: any) {
    return {
      success: true,
      data: await this.vocab.getSettings(req.user.userId),
    };
  }

  @Put('settings')
  async saveSettings(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.updateSettings(req.user.userId, body || {}),
    };
  }

  @Post('audio')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async audio(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.generateAudio(
        req.user.userId,
        body?.word,
        !!body?.force,
      ),
    };
  }

  @Post('extract')
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  async extract(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.ai.extract(req.user.userId, {
        text: body?.text,
        images: body?.images,
      }),
    };
  }

  @Post('sentences')
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async sentences(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.ai.generateSentences(
        req.user.userId,
        Array.isArray(body?.terms) ? body.terms : [],
        body?.context,
      ),
    };
  }

  @Post('pronunciation')
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  async pronunciation(@Body() body: any, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.evaluatePronunciation(req.user.userId, {
        word: body?.wordId || body?.word,
        text: body?.text,
        samples: decodePcm(body?.audio),
      }),
    };
  }

  @Get('pronunciation')
  async pronunciationHistory(@Query('wordId') wordId: string, @Req() req: any) {
    return {
      success: true,
      data: await this.vocab.pronunciationHistory(req.user.userId, wordId),
    };
  }
}
