import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ActivitiesModule } from './modules/activities/activities.module';
import { ChatModule } from './modules/chat/chat.module';
import { NutritionModule } from './modules/nutrition/nutrition.module';
import { CompletionsModule } from './modules/completions/completions.module';
import { AnalyzeFoodModule } from './modules/analyze-food/analyze-food.module';
import { BodyAnalysisModule } from './modules/body-analysis/body-analysis.module';
import { AiSuggestionsModule } from './modules/ai-suggestions/ai-suggestions.module';
import { AuthModule } from './modules/auth/auth.module';
import { PreferencesModule } from './modules/preferences/preferences.module';
import { SkinFoldModule } from './modules/skin-fold/skin-fold.module';
import { XpModule } from './modules/xp/xp.module';
import { PrismaService } from './config/prisma.service';
import { NotesModule } from './modules/notes/notes.module';
import { ScheduleModule } from '@nestjs/schedule';
import { PhysicalActivitiesModule } from './modules/physical-activities/physical-activities.module';
import { SavedMealsModule } from './modules/saved-meals/saved-meals.module';
import { AICostModule } from './modules/ai-cost/ai-cost.module';
import { MealPrepModule } from './modules/meal-prep/meal-prep.module';
import { ExpensesModule } from './modules/expenses/expenses.module';
import { MercadoPagoModule } from './modules/mercadopago/mercadopago.module';
import { QuickActionsModule } from './modules/quick-actions/quick-actions.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { CalendarModule } from './modules/calendar/calendar.module';
import { DayScoreModule } from './modules/day-score/day-score.module';
import { HydrationModule } from './modules/hydration/hydration.module';
import { SleepModule } from './modules/sleep/sleep.module';
import { CountersModule } from './modules/counters/counters.module';
import { SweatTestModule } from './modules/sweat-test/sweat-test.module';
import { ShoppingListModule } from './modules/shopping-list/shopping-list.module';
import { McpModule } from './modules/mcp/mcp.module';
import { GoalModule } from './modules/goal/goal.module';
import { BriefingModule } from './modules/briefing/briefing.module';
import { DeviceTokensModule } from './modules/device-tokens/device-tokens.module';
import { PrintingModule } from './modules/printing/printing.module';
import { VocabModule } from './modules/vocab/vocab.module';
@Module({
  imports: [
    ThrottlerModule.forRoot([{
      ttl: 60000,
      limit: 60,
    }]),
    ScheduleModule.forRoot(),
    ActivitiesModule,
    ChatModule,
    NutritionModule,
    CompletionsModule,
    AnalyzeFoodModule,
    BodyAnalysisModule,
    AiSuggestionsModule,
    AuthModule,
    PreferencesModule,
    SkinFoldModule,
    XpModule,
    NotesModule,
    PhysicalActivitiesModule,
    SavedMealsModule,
    AICostModule,
    MealPrepModule,
    TasksModule,
    CalendarModule,
    DayScoreModule,
    HydrationModule,
    SleepModule,
    CountersModule,
    SweatTestModule,
    ShoppingListModule,
    McpModule,
    GoalModule,
    BriefingModule,
    DeviceTokensModule,
    ExpensesModule,
    MercadoPagoModule,
    QuickActionsModule,
    PrintingModule,
    VocabModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    PrismaService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
  ],
})
export class AppModule {}
