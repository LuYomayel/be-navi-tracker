import { Module } from '@nestjs/common';
import { PrismaService } from '../../config/prisma.service';
import { CompletionsModule } from '../completions/completions.module';
import { GoalModule } from '../goal/goal.module';
import { AICostModule } from '../ai-cost/ai-cost.module';
import { VocabController } from './vocab.controller';
import { VocabService } from './vocab.service';
import { VocabAudioService } from './vocab-audio.service';
import { VocabAiService } from './vocab-ai.service';
import { VocabSpeechService } from './vocab-speech.service';
import { PronunciationEngine } from './pronunciation-engine';

@Module({
  imports: [CompletionsModule, GoalModule, AICostModule],
  controllers: [VocabController],
  providers: [
    VocabService,
    VocabAudioService,
    VocabAiService,
    VocabSpeechService,
    PronunciationEngine,
    PrismaService,
  ],
  exports: [VocabService, VocabAiService],
})
export class VocabModule {}
