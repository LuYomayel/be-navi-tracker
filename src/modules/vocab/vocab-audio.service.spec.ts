import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  VocabAudioService,
  DEFAULT_VOICE_ID,
  phraseToSpeak,
} from './vocab-audio.service';

describe('VocabAudioService', () => {
  let dir: string;
  let prisma: any;
  let service: VocabAudioService;
  let fetchMock: jest.Mock;
  const env = { ...process.env };

  const word = (over: Record<string, any> = {}) => ({
    id: 'w1',
    term: 'thorough',
    example: 'I did a thorough review.',
    sourcePhrase: 'She did a thorough job.',
    sentences: null,
    audioTermPath: null,
    audioPhrasePath: null,
    audioPhraseText: null,
    ...over,
  });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vocab-audio-'));
    process.env.UPLOADS_DIR = dir;
    process.env.ELEVENLABS_API_KEY = 'test-key';
    process.env.PUBLIC_API_URL = 'https://api.test/';
    delete process.env.ELEVENLABS_VOICE_ID;
    prisma = { vocabWord: { update: jest.fn().mockResolvedValue({}) } };
    service = new VocabAudioService(prisma);
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array(2000).buffer,
    });
    (global as any).fetch = fetchMock;
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    process.env = { ...env };
  });

  it('phraseToSpeak: el ejemplo propio, si no una frase suya, si no donde la leyo', () => {
    expect(phraseToSpeak(word())).toBe('I did a thorough review.');
    expect(phraseToSpeak(word({ example: null, sentences: ['Mine.'] }))).toBe('Mine.');
    expect(phraseToSpeak(word({ example: null }))).toBe('She did a thorough job.');
    expect(phraseToSpeak(word({ example: null, sourcePhrase: null }))).toBeNull();
  });

  it('sin API key no hace nada', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const w = word();
    expect(await service.ensureAudio(w)).toBe(w);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('graba la palabra sola y su frase con la voz australiana', async () => {
    const r = await service.ensureAudio(word());
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain(`/text-to-speech/${DEFAULT_VOICE_ID}`);
    expect(fetchMock.mock.calls[0][1].headers['xi-api-key']).toBe('test-key');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe('thorough');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).text).toBe(
      'I did a thorough review.',
    );
    expect(r.audioTermPath).toMatch(/^vocab\/w1-term-[0-9a-f]{8}\.mp3$/);
    expect(fs.existsSync(path.join(dir, r.audioTermPath as string))).toBe(true);
    expect(fs.existsSync(path.join(dir, r.audioPhrasePath as string))).toBe(true);
    expect(prisma.vocabWord.update).toHaveBeenCalledWith({
      where: { id: 'w1' },
      data: expect.objectContaining({
        audioTermPath: r.audioTermPath,
        audioPhraseText: 'I did a thorough review.',
      }),
    });
  });

  it('usa la voz elegida en ajustes', async () => {
    await service.ensureAudio(word(), 'voz-custom');
    expect(fetchMock.mock.calls[0][0]).toContain('/text-to-speech/voz-custom');
  });

  it('si ya tiene todo no vuelve a gastar', async () => {
    const w = word({
      audioTermPath: 'vocab/w1-term.mp3',
      audioPhrasePath: 'vocab/w1-phrase-x.mp3',
      audioPhraseText: 'I did a thorough review.',
    });
    expect(await service.ensureAudio(w)).toBe(w);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('si cambio la frase regraba solo la frase y borra la vieja', async () => {
    fs.mkdirSync(path.join(dir, 'vocab'));
    fs.writeFileSync(path.join(dir, 'vocab/w1-phrase-old.mp3'), 'x');
    const r = await service.ensureAudio(
      word({
        audioTermPath: 'vocab/w1-term.mp3',
        audioPhrasePath: 'vocab/w1-phrase-old.mp3',
        audioPhraseText: 'Frase vieja.',
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(r.audioPhrasePath).not.toBe('vocab/w1-phrase-old.mp3');
    expect(fs.existsSync(path.join(dir, 'vocab/w1-phrase-old.mp3'))).toBe(false);
  });

  it('si ElevenLabs falla tira error (lo ataja quien llama)', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => 'bad key' });
    await expect(service.ensureAudio(word())).rejects.toThrow(/ElevenLabs 401/);
  });

  it('url: absoluta, sin doble barra', () => {
    expect(service.url('vocab/w1-term.mp3')).toBe(
      'https://api.test/uploads/vocab/w1-term.mp3',
    );
    expect(service.url(null)).toBeNull();
  });

  it('si cambio solo la palabra regraba esa y no la frase, con otro nombre (cache)', async () => {
    fs.mkdirSync(path.join(dir, 'vocab'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'vocab/w1-term.mp3'), 'x');
    const r = await service.ensureAudio(
      word({
        term: 'throughout',
        audioTermPath: 'vocab/w1-term.mp3',
        audioPhrasePath: 'vocab/w1-phrase-x.mp3',
        audioPhraseText: 'I did a thorough review.',
      }),
      null,
      'term',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).text).toBe('throughout');
    expect(r.audioTermPath).not.toBe('vocab/w1-term.mp3');
    expect(fs.existsSync(path.join(dir, 'vocab/w1-term.mp3'))).toBe(false);
  });
});
