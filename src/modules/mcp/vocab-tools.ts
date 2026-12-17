import { z } from 'zod';
import { VocabService, WordFilter } from '../vocab/vocab.service';
import { VocabAiService } from '../vocab/vocab-ai.service';

/**
 * Tools MCP del vocabulario de ingles (objetivo "Sonar natural en ingles"):
 * cargar palabras, repaso espaciado, uso real, clase, desafio de hablar.
 */
export interface VocabToolsDeps {
  vocab: VocabService;
  ai: VocabAiService;
}

type AddTool = (
  name: string,
  config: {
    title?: string;
    description: string;
    inputSchema?: Record<string, z.ZodTypeAny>;
  },
  handler: (args: any) => Promise<any>,
) => void;

const text = (message: string) => ({
  content: [{ type: 'text' as const, text: message }],
});

const FILTRO: Record<string, WordFilter> = {
  todas: 'all',
  nuevas: 'new',
  por_aprender: 'learning',
  aprendiendo: 'learning',
  dominadas: 'mastered',
  usadas: 'used',
  sin_usar: 'unused',
  para_hoy: 'due',
};

const TIPO: Record<string, string> = {
  palabra: 'word',
  frase: 'phrase',
  phrasal_verb: 'phrasal_verb',
  idiom: 'idiom',
  slang: 'slang',
};

const ESTADO: Record<string, string> = {
  new: 'nueva',
  learning: 'aprendiendo',
  mastered: 'dominada',
};

const splitWords = (a: any): string[] => {
  const list = Array.isArray(a.palabras) ? a.palabras : [];
  const single = typeof a.palabra === 'string' ? a.palabra.split(/[,;\n]/) : [];
  return [...list, ...single].map((s) => String(s).trim()).filter(Boolean);
};

/** Ficha completa de una palabra, para repasarla. */
function card(w: any, opts: { meaning?: boolean } = { meaning: true }): string {
  const L = [`• ${w.term}${w.kind && w.kind !== 'word' ? ` (${w.kind})` : ''}`];
  if (w.sourcePhrase) L.push(`  Donde la leíste: "${w.sourcePhrase}"${w.source ? ` — ${w.source}` : ''}`);
  else if (w.source) L.push(`  Fuente: ${w.source}`);
  if (opts.meaning !== false) {
    if (w.meaning) L.push(`  Significado: ${w.meaning}`);
    if (w.example) L.push(`  Tu ejemplo: ${w.example}`);
  }
  const own = Array.isArray(w.sentences) ? w.sentences : [];
  for (const s of own) L.push(`  Tu frase: ${s}`);
  if (w.audioTermUrl) L.push(`  🔊 Palabra: ${w.audioTermUrl}`);
  if (w.audioPhraseUrl) L.push(`  🔊 Frase: ${w.audioPhraseUrl}`);
  return L.join('\n');
}

export function registerVocabTools(
  add: AddTool,
  userId: string,
  { vocab, ai }: VocabToolsDeps,
) {
  add(
    'agregar_palabra',
    {
      title: 'Agregar palabra o expresión de inglés',
      description:
        'Guarda una palabra o expresión nueva de inglés que el usuario leyó o escuchó (vocabulario del objetivo "Sonar natural en inglés"). Genera el audio con acento australiano y marca solo el hábito de inglés del día. Si ya estaba guardada, completa los datos sin duplicarla. Para varias, llamala una vez por palabra.',
      inputSchema: {
        termino: z.string().describe('La palabra o expresión en inglés'),
        frase: z.string().optional().describe('Frase exacta donde la leyó'),
        fuente: z.string().optional().describe('De qué lectura salió (libro, artículo, serie)'),
        significado: z
          .string()
          .optional()
          .describe('Significado, en palabras del usuario. Si no se pasa, lo completa la IA en castellano (según la frase, si vino)'),
        ejemplo: z.string().optional().describe('Ejemplo propio, en inglés'),
        tipo: z.enum(Object.keys(TIPO) as [string, ...string[]]).optional(),
        clase: z
          .string()
          .optional()
          .describe('YYYY-MM-DD de la clase para la que la prepara (English by Annie)'),
      },
    },
    async (a) => {
      const r = await vocab.addWord(userId, {
        term: a.termino,
        sourcePhrase: a.frase,
        source: a.fuente,
        meaning: a.significado,
        example: a.ejemplo,
        kind: a.tipo ? TIPO[a.tipo] : undefined,
        classDate: a.clase,
      });
      const head = r.created
        ? `Guardada. Primer repaso: ${r.word.nextReviewDate}.`
        : 'Ya la tenías guardada; actualicé lo que mandaste.';
      const missing = [
        !r.word.meaning && 'significado',
        !r.word.example && 'un ejemplo tuyo',
      ].filter(Boolean);
      return text(
        `${head}\n${card(r.word)}${missing.length ? `\nFalta: ${missing.join(' y ')}.` : ''}`,
      );
    },
  );

  add(
    'editar_palabra',
    {
      title: 'Editar una palabra guardada',
      description:
        'Corrige o completa una palabra del vocabulario de inglés: significado, ejemplo, frase, fuente, frases propias o la clase para la que se prepara. Solo cambia lo que se manda.',
      inputSchema: {
        palabra: z.string().describe('La palabra a editar (o parte, o su id)'),
        termino: z.string().optional().describe('Nuevo texto de la palabra'),
        frase: z.string().optional(),
        fuente: z.string().optional(),
        significado: z.string().optional(),
        ejemplo: z.string().optional(),
        frases: z.array(z.string()).optional().describe('Frases propias (reemplaza las que tenía)'),
        clase: z.string().optional().describe('YYYY-MM-DD, o vacío para sacarla de la clase'),
      },
    },
    async (a) => {
      const w = await vocab.updateWord(userId, a.palabra, {
        term: a.termino,
        sourcePhrase: a.frase,
        source: a.fuente,
        meaning: a.significado,
        example: a.ejemplo,
        sentences: a.frases,
        classDate: a.clase,
      });
      return text(`Actualizada.\n${card(w)}`);
    },
  );

  add(
    'borrar_palabra',
    {
      title: 'Borrar una palabra',
      description:
        'Borra una palabra del vocabulario de inglés con sus repasos y usos. No se puede deshacer.',
      inputSchema: { palabra: z.string().describe('La palabra a borrar (o su id)') },
    },
    async (a) => {
      const r = await vocab.deleteWord(userId, a.palabra);
      return text(`Borrada "${r.term}".`);
    },
  );

  add(
    'repaso_vocabulario',
    {
      title: 'Repaso de vocabulario de hoy',
      description:
        'Devuelve las palabras de inglés que tocan repasar hoy (repetición espaciada). Mostrale de a una la palabra y la frase donde la leyó, pedile el significado o una frase propia, y recién después mostrale el significado guardado. Con su respuesta llamá a responder_repaso.',
    },
    async () => {
      const due = await vocab.dueToday(userId);
      if (!due.length) return text('No hay nada para repasar hoy. 🎉');
      return text(
        `${due.length} para repasar hoy:\n\n${due.map((w) => card(w)).join('\n\n')}\n\nPor cada una: responder_repaso con bien / más o menos / mal.`,
      );
    },
  );

  add(
    'responder_repaso',
    {
      title: 'Responder un repaso',
      description:
        'Registra cómo le fue al usuario con una palabra en el repaso: "bien" (se la acordó), "más o menos" o "mal". Eso define cuándo vuelve a aparecer. Cuando no queda ninguna pendiente se marca el hábito de inglés.',
      inputSchema: {
        palabra: z.string().describe('La palabra repasada'),
        resultado: z.enum(['bien', 'mas_o_menos', 'mal']),
      },
    },
    async (a) => {
      const r = await vocab.answerReview(userId, a.palabra, a.resultado);
      const when =
        r.status === 'mastered'
          ? 'Dominada: ya no vuelve al repaso.'
          : `Vuelve el ${r.nextReviewDate} (en ${r.intervalDays} día${r.intervalDays === 1 ? '' : 's'}).`;
      const rest =
        r.remaining === 0
          ? r.habitMarked
            ? 'Terminaste el repaso del día: hábito de inglés marcado. ✅'
            : 'Terminaste el repaso del día. ✅'
          : `Quedan ${r.remaining} por repasar.`;
      return text(`"${r.term}": ${when}\n${rest}`);
    },
  );

  add(
    'marcar_usada',
    {
      title: 'Marcar que usó una palabra',
      description:
        'Registra que el usuario USÓ una palabra de verdad (en clase, en una charla, en el trabajo), con fecha y contexto. Es la métrica que más importa y hace avanzar el objetivo. Acepta varias palabras separadas por coma.',
      inputSchema: {
        palabra: z.string().optional().describe('Una o varias palabras separadas por coma'),
        palabras: z.array(z.string()).optional(),
        fecha: z.string().optional().describe('YYYY-MM-DD. Por defecto hoy.'),
        contexto: z
          .enum(['clase', 'charla', 'trabajo', 'otro'])
          .optional()
          .describe('Dónde la usó'),
        nota: z.string().optional().describe('Qué dijo o en qué situación'),
      },
    },
    async (a) => {
      const refs = splitWords(a);
      if (!refs.length) return text('Decime qué palabra usaste.');
      const r = await vocab.markUsed(userId, refs, {
        date: a.fecha,
        context: a.contexto,
        note: a.nota,
      });
      const L: string[] = [];
      if (r.marked.length) {
        L.push(`Anotado como usada (${r.date}): ${r.marked.join(', ')}.`);
        if (r.usedReal !== null) {
          L.push(`Ya usaste de verdad ${r.usedReal} palabra${r.usedReal === 1 ? '' : 's'} distinta${r.usedReal === 1 ? '' : 's'}.`);
        }
      }
      if (r.notFound.length) {
        L.push(`No encontré guardadas: ${r.notFound.join(', ')}. Agregalas con agregar_palabra.`);
      }
      return text(L.join('\n'));
    },
  );

  add(
    'list_vocabulario',
    {
      title: 'Listar vocabulario',
      description:
        'Lista las palabras de inglés guardadas, con estado (nueva, aprendiendo, dominada), cuántas veces las usó de verdad y cuándo toca repasarlas.',
      inputSchema: {
        filtro: z.enum(Object.keys(FILTRO) as [string, ...string[]]).optional(),
        buscar: z.string().optional().describe('Texto a buscar en la palabra'),
      },
    },
    async (a) => {
      const words = await vocab.list(userId, {
        filter: a.filtro ? FILTRO[a.filtro] : 'all',
        search: a.buscar,
      });
      if (!words.length) return text('No hay palabras con ese filtro.');
      return text(
        `${words.length} palabra${words.length === 1 ? '' : 's'}:\n${words
          .map(
            (w: any) =>
              `• ${w.term} — ${ESTADO[w.status] || w.status}${w.realUses ? ` · usada ${w.realUses}×` : ''}${w.nextReviewDate ? ` · repaso ${w.nextReviewDate}` : ''}${w.meaning ? ` · ${w.meaning}` : ''}`,
          )
          .join('\n')}`,
      );
    },
  );

  add(
    'palabras_de_ayer',
    {
      title: 'Palabras de ayer',
      description:
        'Devuelve las palabras de inglés que el usuario cargó ayer (o en la fecha indicada), con la frase donde aparecieron, el significado y el audio. Para el repaso de la mañana: que las relea y arme una frase propia con cada una; después registrá cómo le fue con responder_repaso.',
      inputSchema: {
        fecha: z.string().optional().describe('YYYY-MM-DD. Por defecto ayer.'),
      },
    },
    async (a) => {
      const r = await vocab.wordsOfDay(userId, a.fecha);
      if (!r.words.length) return text(`No cargaste palabras el ${r.date}.`);
      return text(
        `Palabras del ${r.date} (${r.words.length}):\n\n${r.words.map((w) => card(w)).join('\n\n')}`,
      );
    },
  );

  add(
    'preparar_clase',
    {
      title: 'Preparar la clase de inglés',
      description:
        'Devuelve las palabras marcadas para una clase del club de conversación (English by Annie) con las frases propias del usuario y el audio, para repasarlas antes de entrar. Sin fecha, toma la próxima clase que tenga palabras. Después de la clase, marcá las que llegó a usar con marcar_usada (contexto "clase").',
      inputSchema: {
        fecha: z.string().optional().describe('YYYY-MM-DD de la clase'),
      },
    },
    async (a) => {
      const r = await vocab.prepareClass(userId, a.fecha);
      if (!r.classDate || !r.words.length) {
        return text(
          'No hay palabras preparadas para esa clase. Cargalas con agregar_palabra (campo "clase") o con generar_frases.',
        );
      }
      const short = r.words.length < 5 ? `\n\nVan ${r.words.length} de 5: faltan ${5 - r.words.length}.` : '';
      return text(
        `Clase del ${r.classDate} — ${r.words.length} palabra${r.words.length === 1 ? '' : 's'}:\n\n${r.words.map((w) => card(w)).join('\n\n')}${short}`,
      );
    },
  );

  add(
    'extraer_vocabulario_pdf',
    {
      title: 'Extraer vocabulario de un material',
      description:
        'Lee el texto de un material de inglés (por ejemplo el PDF de vocabulario que manda English by Annie) y extrae palabras, frases, phrasal verbs, idioms y slang, cada una con la frase donde aparece. Devuelve la lista para que el usuario elija cinco. Pasale el texto completo del documento; si el usuario subió el PDF en la app, se hace desde la pantalla Inglés.',
      inputSchema: {
        texto: z.string().describe('Texto completo del documento'),
      },
    },
    async (a) => {
      const list = await ai.extract(userId, { text: a.texto });
      if (!list.length) return text('No encontré vocabulario para extraer en ese texto.');
      return text(
        `Encontré ${list.length}. Elegí cinco:\n${list
          .map(
            (c, i) =>
              `${i + 1}. ${c.term} (${c.kind})${c.meaning ? ` — ${c.meaning}` : ''}${c.phrase ? `\n   "${c.phrase}"` : ''}`,
          )
          .join('\n')}\n\nCon las elegidas llamá a generar_frases.`,
      );
    },
  );

  add(
    'generar_frases',
    {
      title: 'Generar frases con las palabras elegidas',
      description:
        'Arma dos frases en inglés por cada palabra elegida, usando el contexto del usuario (trabajo, calistenia, Nueva Zelanda; sale de su nota fija salvo que se mande otro). Por defecto las guarda como palabras marcadas para la clase indicada, con sus frases y su audio.',
      inputSchema: {
        palabras: z.array(z.string()).describe('Las palabras o expresiones elegidas'),
        contexto: z
          .string()
          .optional()
          .describe('Qué está viviendo el usuario ahora (reemplaza la nota fija por esta vez)'),
        clase: z.string().optional().describe('YYYY-MM-DD de la clase para la que se preparan'),
        guardar: z.boolean().optional().describe('false para solo verlas sin guardar'),
      },
    },
    async (a) => {
      const result = await ai.generateSentences(userId, a.palabras || [], a.contexto);
      const save = a.guardar !== false;
      if (save) {
        for (const item of result) {
          await vocab.addWord(userId, {
            term: item.term,
            sentences: item.sentences,
            classDate: a.clase,
          });
        }
      }
      return text(
        `${result
          .map((r) => `• ${r.term}\n${r.sentences.map((s) => `  - ${s}`).join('\n') || '  (sin frases)'}`)
          .join('\n')}\n\n${save ? `Guardadas${a.clase ? ` para la clase del ${a.clase}` : ''}. Son un punto de partida: armá las tuyas con editar_palabra.` : 'No se guardaron.'}`,
      );
    },
  );

  add(
    'desafio_semanal',
    {
      title: 'Desafío de hablar de la semana',
      description:
        'Devuelve el desafío de hablar de esta semana: el tema, las palabras guardadas que tiene que usar y el tiempo (las primeras semanas sin reloj, después 3, 2 y 1 minuto). El usuario cuenta la historia en voz alta; después decile qué palabras guardadas usó y qué podría haber dicho más natural, y cerralo con completar_desafio.',
      inputSchema: {
        tema: z.string().optional().describe('Para cambiar el tema propuesto de esta semana'),
      },
    },
    async (a) => {
      const c: any = await vocab.weeklyChallenge(userId, { topic: a.tema });
      const words = Array.isArray(c.words) ? c.words : [];
      return text(
        [
          `Desafío de la semana del ${c.weekStart}${c.status === 'done' ? ' (ya hecho ✅)' : ''}`,
          `Tema: ${c.topic}`,
          `Tiempo: ${c.minutes ? `${c.minutes} minuto${c.minutes === 1 ? '' : 's'}` : 'sin reloj, tranquilo'}`,
          words.length
            ? `Palabras a usar: ${words.join(', ')}`
            : 'Todavía no tenés palabras guardadas sin usar: hablá libre.',
        ].join('\n'),
      );
    },
  );

  add(
    'completar_desafio',
    {
      title: 'Cerrar el desafío de la semana',
      description:
        'Marca hecho el desafío de hablar de esta semana, con las palabras guardadas que el usuario llegó a usar y la devolución (qué podría haber dicho más natural). Lo usado acá es práctica: no cuenta como uso real.',
      inputSchema: {
        palabras_usadas: z.array(z.string()).optional(),
        devolucion: z.string().optional().describe('Qué podría haber dicho más natural'),
      },
    },
    async (a) => {
      const c: any = await vocab.completeChallenge(userId, {
        usedWords: a.palabras_usadas || [],
        notes: a.devolucion,
      });
      const used = Array.isArray(c.usedWords) ? c.usedWords : [];
      return text(
        `Desafío hecho. ✅${used.length ? ` Usaste: ${used.join(', ')}.` : ''}`,
      );
    },
  );

  add(
    'estadisticas_vocabulario',
    {
      title: 'Estadísticas de vocabulario',
      description:
        'Resumen del vocabulario de inglés: palabras por semana, % que recuerda en los repasos, cuántas llegó a usar de verdad, desafíos hechos y puntaje de pronunciación.',
    },
    async () => {
      const s = await vocab.stats(userId);
      return text(
        [
          `Palabras guardadas: ${s.total} (${s.byStatus.new} nuevas, ${s.byStatus.learning} aprendiendo, ${s.byStatus.mastered} dominadas)`,
          `Para repasar hoy: ${s.dueToday}`,
          `Repasos: ${s.reviews.total}${s.recallPct !== null ? ` — te acordaste bien el ${s.recallPct}%` : ''}`,
          `Usadas de verdad: ${s.usedReal} palabras usadas en contexto real${s.usedPct !== null ? ` (${s.usedPct}% de las guardadas)` : ''}, ${s.realUsages} usos en total`,
          `Por semana: ${s.perWeek.map((w) => `${w.weekStart.slice(5)}: ${w.added}`).join(' · ')}`,
          `Desafíos de hablar hechos: ${s.challengesDone}`,
          s.pronunciationAvg !== null
            ? `Pronunciación (últimos intentos): ${s.pronunciationAvg}/100`
            : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
    },
  );

  add(
    'configurar_vocabulario',
    {
      title: 'Configurar el vocabulario',
      description:
        'Muestra o cambia la configuración del vocabulario de inglés: la nota fija con el contexto del usuario (temas de su vida para armar frases) y la voz de ElevenLabs. Sin parámetros solo muestra la configuración.',
      inputSchema: {
        contexto: z.string().optional().describe('Nota fija: trabajo, entrenamiento, planes...'),
        voz: z.string().optional().describe('voice_id de ElevenLabs (vacío = australiana por defecto)'),
        regenerar_audio: z
          .boolean()
          .optional()
          .describe('true para generar el audio de las palabras que no lo tienen'),
      },
    },
    async (a) => {
      const changed = a.contexto !== undefined || a.voz !== undefined;
      const s = changed
        ? await vocab.updateSettings(userId, {
            personalContext: a.contexto,
            voiceId: a.voz,
          })
        : await vocab.getSettings(userId);
      const L = [
        `Contexto para las frases: ${s.personalContext || '(sin cargar)'}`,
        `Voz: ${s.voiceId || 'australiana por defecto (Charlie)'}`,
        `Audio: ${s.audioEnabled ? 'activo' : 'apagado (falta la key de ElevenLabs en el servidor)'}`,
      ];
      if (a.regenerar_audio) {
        const r = await vocab.generateAudio(userId, null, false);
        L.push(`Audio generado para ${r.generated} de ${r.total} palabras.${r.failed.length ? ` Fallaron: ${r.failed.join('; ')}` : ''}`);
      }
      return text(L.join('\n'));
    },
  );
}
