import * as pc from 'playcanvas';
import { content } from '../../content';
import { presentEnding } from '../../content/endings';
import { getItemByFlag } from '../../content/items';
import { clockPuzzleContent, safePuzzleContent } from '../../content/puzzles';
import { villaGreybox } from '../../content/scenes/villaGreybox';
import { useStoryStore } from '../../stores/storyStore';
import type { StoryFlagValue } from '../../shared/types/content';
import type { PuzzleView } from '../../shared/types/puzzle';
import type { SaveData, Vec3Tuple } from '../../shared/types/save';
import type { SceneNpcSpot, SceneRegion, SceneSpawn } from '../../shared/types/scene';
import { createCollisionWorld, PLAYER_RADIUS, type CollisionWorld } from '../collision/CollisionWorld.ts';
import { buildClueJournalView } from '../clues/clueJournal.ts';
import {
  DialogueSystem,
  type ConversationEndEvent,
} from '../dialogue/DialogueSystem';
import { InspectionSystem } from '../inspection/InspectionSystem';
import { buildInventoryView } from '../inventory/inventory.ts';
import { InteractionSystem } from '../interaction/InteractionSystem';
import {
  getPropInteractionRadius,
  INTERACTION_DISTANCE,
} from '../interaction/interactionTuning';
import { PlayerController } from '../player/PlayerController';
import { PlayerHands } from '../player/PlayerHands';
import { ClockPuzzle } from '../puzzles/ClockPuzzle';
import type { PuzzleHost } from '../puzzles/PuzzleHost';
import { SafePuzzle } from '../puzzles/SafePuzzle';
import { createNewSave, type SaveManager } from '../save/SaveManager';
import { DEFAULT_SETTINGS } from '../save/defaults';
import { DoorSystem } from '../scene/DoorSystem.ts';
import { DOOR_THICKNESS } from '../scene/sceneGeometry.ts';
import { NightSky, NIGHT_CLEAR_COLOR } from '../scene/NightSky';
import { SceneManager } from '../scene/SceneManager';
import { resolveEnding } from '../story/endingResolver';
import { resolveActiveObjective } from '../story/questProgress';
import { resolveObjectiveGuidance, type ObjectiveGuidance } from '../story/objectiveGuidance';
import { buildObjectiveMarker } from '../navigation/objectiveMarker';
import type { StoryFlags } from '../story/conditions';
import { GroundPathGuide } from '../navigation/GroundPathGuide';
import type { GameEventBus } from './GameEvents';
import { DialoguePointerLockRestore } from './dialoguePointerLockRestore.ts';
import { createPreloadGate, type PreloadGate } from './preloadGate.ts';
import { VoiceAudioPlayer } from '../audio/VoiceAudioPlayer.ts';

const AUTOSAVE_INTERVAL_MS = 5000;
/** 启动阶段最多等待主场景 GLB 的时间（毫秒）；超时后先以灰盒放行，GLB 在后台继续加载并无缝替换。 */
const SCENE_PRELOAD_TIMEOUT_MS = 8000;
const EYE_HEIGHT = 1.7;
const DOOR_INTERACTION_MIN_RADIUS = 0.6;
const CLOCK_INTERACTABLE_ID = 'INT_prop_longcase_clock';
const SAFE_INTERACTABLE_ID = 'INT_prop_safe';
const PHONOGRAPH_INTERACTABLE_ID = 'INT_prop_phonograph';
const STUDY_DESK_DRAWER_INTERACTABLE_ID = 'INT_prop_study_desk_drawer';
/** 小地图位置刷新间隔（秒）。不必每帧都推给 React。 */
const POSE_EMIT_INTERVAL = 0.08;
const POSE_POSITION_EPSILON_SQ = 0.02 * 0.02;
const POSE_YAW_EPSILON = 0.5;
/** 退出对话后鼠标锁定恢复暂未完成时，用这条提示引导玩家点击重试。 */
const POINTER_LOCK_RETRY_PROMPT = '点击画面继续探索';

/**
 * 灰盒走查用：开发构建下以 `?unlock=all` 打开页面时忽略门的剧情解锁条件，
 * 便于直接检查尚未走到解锁条件后的房间与站位。生产构建中不生效。
 */
function isUnlockAllRequested(): boolean {
  return (
    import.meta.env.DEV &&
    new URLSearchParams(window.location.search).get('unlock') === 'all'
  );
}

export interface GameBootstrapOptions {
  canvas: HTMLCanvasElement;
  events: GameEventBus;
  saveManager: SaveManager;
  resume: boolean;
}

export class GameBootstrap {
  static async create(options: GameBootstrapOptions): Promise<GameBootstrap> {
    const settings = await options.saveManager
      .loadSettings()
      .catch(() => DEFAULT_SETTINGS);
    const loaded = options.resume
      ? await options.saveManager.loadSave().catch(() => null)
      : null;

    const initialSave = loaded ?? createNewSave();
    const collision = createCollisionWorld(villaGreybox);
    const spawn = villaGreybox.spawns[0];
    if (!spawn) {
      throw new Error('场景缺少出生点。');
    }
    // 新游戏从出生点开始；旧存档的位置如果已不可站立（例如布局变更后落在墙里），也回到出生点。
    if (!loaded || !isSavedPositionValid(initialSave, collision)) {
      placeAtSpawn(initialSave, spawn);
    }
    useStoryStore.getState().loadFromSave(initialSave);

    return new GameBootstrap(
      options,
      initialSave,
      settings.mouseSensitivity,
      settings.invertY,
      settings.voiceVolume,
      collision,
    );
  }

  private readonly app: pc.Application;
  private readonly canvas: HTMLCanvasElement;
  private readonly events: GameEventBus;
  private readonly saveManager: SaveManager;
  private readonly save: SaveData;
  private readonly sceneManager: SceneManager;
  private readonly nightSky: NightSky;
  private readonly player: PlayerController;
  private readonly hands: PlayerHands;
  private readonly doors: DoorSystem;
  private readonly interaction: InteractionSystem;
  private readonly dialogue: DialogueSystem;
  private readonly inspection: InspectionSystem;
  private readonly clockPuzzle: ClockPuzzle;
  private readonly safePuzzle: SafePuzzle;
  private readonly clueTitles: ReadonlyMap<string, string>;
  private readonly regionNames: ReadonlyMap<string, string>;
  private readonly npcNames: ReadonlyMap<string, string>;
  private readonly unsubscribeStory: () => void;
  private readonly playerPosition = new pc.Vec3();
  private readonly sceneId: string;
  private readonly regions: readonly SceneRegion[];
  private currentRegionId: string | null = null;
  private lastPrompt: string | null = null;
  private poseEmitElapsed = 0;
  private lastEmittedPosition: Vec3Tuple | null = null;
  private lastEmittedYaw: number | null = null;
  private readonly preloadGate: PreloadGate;
  private autosaveTimer: number | null = null;
  private started = false;
  private hasEntered = false;
  private dialogueOpen = false;
  private readonly dialoguePointerLockRestore = new DialoguePointerLockRestore(
    () => this.player.requestPointerLock(),
  );
  private readonly voiceAudio = new VoiceAudioPlayer();
  private readonly groundPathGuide: GroundPathGuide;
  private groundPathTargetRegionId: string | null = null;
  private objectiveGuidance: ObjectiveGuidance | null = null;
  private readonly guidePosition = new pc.Vec3();
  private readonly guideOffset = new pc.Vec3();
  private readonly guideProjection = new pc.Vec3();
  private inspectionOpen = false;
  private journalOpen = false;
  private inventoryOpen = false;
  private activePuzzle: 'clock' | 'safe' | null = null;
  private endingShown = false;
  private pendingEnding = false;
  private destroyed = false;

  private constructor(
    options: GameBootstrapOptions,
    save: SaveData,
    sensitivity: number,
    invertY: boolean,
    voiceVolume: number,
    collision: CollisionWorld,
  ) {
    this.canvas = options.canvas;
    this.events = options.events;
    this.saveManager = options.saveManager;
    this.save = save;
    this.voiceAudio.setVolume(voiceVolume);
    this.regions = villaGreybox.regions;
    this.interaction = new InteractionSystem(
      INTERACTION_DISTANCE,
      (origin, direction, maxDistance) =>
        collision.raycast(
          origin.x,
          origin.y,
          origin.z,
          direction.x,
          direction.y,
          direction.z,
          maxDistance,
        ),
    );
    this.clueTitles = new Map(content.clues.map((clue) => [clue.id, clue.title]));
    this.regionNames = new Map(
      villaGreybox.regions.map((region) => [region.id, region.name]),
    );
    this.npcNames = new Map(content.npcs.map((npc) => [npc.id, npc.name]));

    this.dialogue = new DialogueSystem({
      dialogues: content.dialogues,
      choiceGuides: content.dialogueChoiceGuides,
      npcNames: this.npcNames,
      host: {
        getFlags: () => useStoryStore.getState().storyFlags,
        getActiveTaskId: () => useStoryStore.getState().activeTaskId,
        setFlag: (key, value) => this.setFlagWithItemNotice(key, value),
        discoverClue: (clueId) => {
          useStoryStore.getState().discoverClue(clueId);
        },
        recordChoice: (nodeId, choiceId) =>
          useStoryStore.getState().recordChoice(nodeId, choiceId),
        onChange: (view) => {
          this.events.emit('dialogue.changed', { view });
          if (view === null) {
            this.voiceAudio.stop();
            this.finishDialogue();
            return;
          }
          this.voiceAudio.play(view.line?.audioUrl ?? null);
          this.sceneManager.setNpcSpeaking(
            view.npcId,
            view.line?.speaker === 'npc',
          );
        },
        onConversationEnd: (event) => this.handleConversationEnd(event),
      },
    });

    this.inspection = new InspectionSystem({
      inspectables: content.inspectables,
      host: {
        getFlags: () => useStoryStore.getState().storyFlags,
        setFlag: (key, value) => this.setFlagWithItemNotice(key, value),
        discoverClue: (clueId) =>
          useStoryStore.getState().discoverClue(clueId),
        getClueTitle: (clueId) => this.clueTitles.get(clueId) ?? null,
        onChange: (view) => {
          this.events.emit('inspection.changed', { view });
          if (view === null) {
            this.finishInspection();
          }
        },
      },
    });

    const puzzleHost: PuzzleHost = {
      getFlags: () => useStoryStore.getState().storyFlags,
      setFlag: (key, value) => this.setFlagWithItemNotice(key, value),
      discoverClue: (clueId) => {
        const firstDiscovery = useStoryStore.getState().discoverClue(clueId);
        return firstDiscovery ? this.clueTitles.get(clueId) ?? clueId : null;
      },
      completePuzzle: (puzzleId) =>
        useStoryStore.getState().completePuzzle(puzzleId),
    };
    this.clockPuzzle = new ClockPuzzle(clockPuzzleContent, puzzleHost);
    this.safePuzzle = new SafePuzzle(safePuzzleContent, puzzleHost);

    const app = new pc.Application(options.canvas, {
      mouse: new pc.Mouse(options.canvas),
      keyboard: new pc.Keyboard(window),
      touch: new pc.TouchDevice(options.canvas),
    });
    app.setCanvasFillMode(pc.FILLMODE_FILL_WINDOW);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    app.graphicsDevice.maxPixelRatio = Math.min(window.devicePixelRatio, 1.5);
    app.scene.ambientLight = new pc.Color(0.1, 0.105, 0.125);
    this.app = app;

    this.sceneManager = new SceneManager(app);
    const scene = this.sceneManager.build(villaGreybox);
    this.sceneManager.applyStoryFlags(useStoryStore.getState().storyFlags);
    this.groundPathGuide = new GroundPathGuide(app);
    this.updateObjectiveGuidance(useStoryStore.getState().storyFlags);
    // 剧情标记变化后重新选择 NPC 站位，并同步任务目标的地面路线。
    this.unsubscribeStory = useStoryStore.subscribe((state) => {
      this.sceneManager.applyStoryFlags(state.storyFlags);
      this.updateObjectiveGuidance(state.storyFlags);
    });
    const sceneModelTask = villaGreybox.modelUrl
      ? this.sceneManager.loadModel(villaGreybox.modelUrl).catch((error: unknown) => {
          console.warn('场景 GLB 加载失败，继续使用灰盒几何：', error);
        })
      : Promise.resolve();
    // 角色 GLB（约 27 MB）放在主场景之后后台加载，不与主场景争抢带宽，也不阻塞「开始探索」；
    // 玩家出生在宅邸外车道，进门前角色已由占位体兜底，加载完成后自动无缝替换。
    const characterModelUrls = villaGreybox.characterModelUrls;
    if (characterModelUrls) {
      void sceneModelTask.finally(() => {
        if (this.destroyed) {
          return;
        }
        void this.sceneManager
          .loadCharacterModels(characterModelUrls)
          .catch((error: unknown) => {
            console.warn('NPC 角色模型加载失败，继续使用占位方盒：', error);
          });
      });
    }
    this.preloadGate = createPreloadGate(sceneModelTask, SCENE_PRELOAD_TIMEOUT_MS);
    this.sceneId = scene.sceneId;
    this.doors = new DoorSystem({
      doors: villaGreybox.doors,
      collision,
      getFlags: () => useStoryStore.getState().storyFlags,
      unlockAll: isUnlockAllRequested(),
      onChange: (doorId, open) => this.sceneManager.setDoorOpen(doorId, open),
    });

    const playerRoot = new pc.Entity('player');
    // 相机效果层：步伐摇晃和冲击震动只写这一层，相机本体保持基准姿态。
    const cameraOffset = new pc.Entity('player_camera_offset');
    const camera = new pc.Entity('player_camera');
    camera.addComponent('camera', {
      clearColor: NIGHT_CLEAR_COLOR,
      fov: 70,
      nearClip: 0.1,
      farClip: 160,
    });
    playerRoot.addChild(cameraOffset);
    cameraOffset.addChild(camera);
    app.root.addChild(playerRoot);
    this.nightSky = new NightSky(app, camera);

    const [x, y, z] = save.player.position;
    playerRoot.setPosition(x, y, z);

    this.player = new PlayerController({
      app,
      canvas: options.canvas,
      root: playerRoot,
      offset: cameraOffset,
      camera,
      sensitivity,
      invertY,
      rotation: save.player.rotation,
      collision,
      eyeHeight: EYE_HEIGHT,
    });
    this.hands = new PlayerHands(app, playerRoot);

    for (const handle of scene.doors) {
      const doorId = handle.door.id;
      this.interaction.register({
        id: doorId,
        entity: handle.anchor,
        // 宽门（双开门、铁门）的可对准范围随门宽放大。
        radius: Math.max(DOOR_INTERACTION_MIN_RADIUS, handle.door.width * 0.5),
        occlusionSlack: DOOR_THICKNESS / 2 + 0.02,
        getPrompt: () => this.doors.getPrompt(doorId),
        canInteract: () => this.doors.isInteractive(doorId),
        interact: (context) => {
          const result = this.doors.use(
            doorId,
            context.playerPosition.x,
            context.playerPosition.z,
          );
          if (result.kind === 'locked' || result.kind === 'blocked') {
            this.events.emit('interaction.activated', {
              id: doorId,
              message: result.message,
            });
          }
        },
      });
    }

    for (const descriptor of scene.interactables) {
      const npcId = descriptor.npcId;
      if (descriptor.kind === 'npc' && npcId) {
        this.interaction.register({
          id: descriptor.id,
          entity: descriptor.entity,
          radius: descriptor.radius,
          getPrompt: () => descriptor.prompt,
          canInteract: () => this.sceneManager.isNpcSpotActive(descriptor.id),
          interact: () => this.openDialogue(npcId, descriptor.id),
        });
        continue;
      }

      this.interaction.register({
        id: descriptor.id,
        entity: descriptor.entity,
        radius: getPropInteractionRadius(descriptor.radius),
        getPrompt: () => this.getPropPrompt(descriptor.id, descriptor.prompt),
        canInteract: () => true,
        interact: () => {
          if (descriptor.id === CLOCK_INTERACTABLE_ID) {
            this.beginClockPuzzle();
            return;
          }
          if (descriptor.id === SAFE_INTERACTABLE_ID) {
            this.beginSafePuzzle();
            return;
          }
          if (this.inspection.has(descriptor.id)) {
            this.beginInspection(descriptor.id);
            return;
          }
          this.events.emit('interaction.activated', {
            id: descriptor.id,
            message: descriptor.message,
          });
        },
      });
    }

    // 读档进入一个已经做过午夜抉择的存档时，直接回到结局演出，
    // 避免停在一个任务全部完成、却没有任何目标的空世界。
    const resumedChoice = save.storyFlags['choice.midnight'];
    this.pendingEnding =
      options.resume &&
      (resumedChoice === 'sign' || resumedChoice === 'refuse');

    app.on('update', this.handleUpdate);
  }

  start(): void {
    if (this.started || this.destroyed) {
      return;
    }
    this.started = true;

    document.addEventListener('pointerlockchange', this.handlePointerLockChange);
    document.addEventListener('pointerlockerror', this.handlePointerLockError);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('resize', this.handleResize);
    window.addEventListener('beforeunload', this.handleBeforeUnload);
    this.autosaveTimer = window.setInterval(() => {
      void this.persist();
    }, AUTOSAVE_INTERVAL_MS);

    this.player.setPaused(true);
    this.app.start();
    // 等待主场景 GLB 就绪（带超时兜底）后再开放「开始探索」，避免慢网络下永久卡在载入中。
    void this.preloadGate.promise.then((outcome) => {
      if (!this.destroyed && outcome !== 'cancelled') {
        this.events.emit('game.ready', { sceneId: this.sceneId });
      }
    });
  }

  resume(): void {
    if (this.destroyed) {
      return;
    }
    if (this.dialoguePointerLockRestore.active) {
      this.dialoguePointerLockRestore.retry();
      return;
    }
    this.player.requestPointerLock();
  }

  setSensitivity(sensitivity: number): void {
    this.player.setSensitivity(sensitivity);
  }

  setInvertY(invertY: boolean): void {
    this.player.setInvertY(invertY);
  }

  setVoiceVolume(volume: number): void {
    this.voiceAudio.setVolume(volume);
  }

  advanceDialogue(): void {
    this.dialogue.advance();
  }

  chooseDialogue(choiceId: string): void {
    this.dialogue.choose(choiceId);
  }

  closeDialogue(): void {
    this.dialogue.close();
  }

  closeInspection(): void {
    this.inspection.close();
  }

  closeClueJournal(): void {
    if (!this.journalOpen) {
      return;
    }
    this.journalOpen = false;
    this.events.emit('clues.changed', { view: null });
    this.player.requestPointerLock();
  }

  closeInventory(): void {
    if (!this.inventoryOpen) {
      return;
    }
    this.inventoryOpen = false;
    this.events.emit('inventory.changed', { view: null });
    this.player.requestPointerLock();
  }

  switchToInventory(): void {
    if (this.journalOpen) {
      this.journalOpen = false;
      this.events.emit('clues.changed', { view: null });
    }
    if (!this.inventoryOpen) {
      this.inventoryOpen = true;
      this.player.setPaused(true);
      this.lastPrompt = null;
      this.events.emit('interaction.prompt', { text: null });
      this.emitInventory();
    }
  }

  switchToClues(): void {
    if (this.inventoryOpen) {
      this.inventoryOpen = false;
      this.events.emit('inventory.changed', { view: null });
    }
    if (!this.journalOpen) {
      this.journalOpen = true;
      this.player.setPaused(true);
      this.lastPrompt = null;
      this.events.emit('interaction.prompt', { text: null });
      this.emitClueJournal();
    }
  }

  closePuzzle(): void {
    if (!this.activePuzzle) {
      return;
    }
    this.activePuzzle = null;
    this.events.emit('puzzle.changed', { view: null });
    this.player.requestPointerLock();
  }

  actPuzzle(actionId: string): void {
    if (this.activePuzzle !== 'clock') {
      return;
    }
    this.events.emit('puzzle.changed', {
      view: this.clockPuzzle.act(actionId),
    });
  }

  submitPuzzleCode(code: string): void {
    if (this.activePuzzle !== 'safe') {
      return;
    }
    this.events.emit('puzzle.changed', {
      view: this.safePuzzle.submit(code),
    });
  }

  private getPropPrompt(id: string, defaultPrompt: string): string {
    const flags = useStoryStore.getState().storyFlags;
    if (id === PHONOGRAPH_INTERACTABLE_ID) {
      if (flags['item.cylinder'] === true && flags['story.heard_recording'] !== true) {
        return '放入蜡筒播放留声机';
      }
      return defaultPrompt;
    }
    if (id === CLOCK_INTERACTABLE_ID) {
      if (flags['story.clock_repaired'] !== true) {
        if (flags['item.clock_key'] === true && flags['item.pendulum'] === true) {
          return '修理与校对落地钟';
        }
        if (flags['item.clock_key'] === true) {
          return '用钥匙查看落地钟';
        }
      }
      return defaultPrompt;
    }
    if (id === SAFE_INTERACTABLE_ID) {
      if (flags['story.safe_opened'] !== true && flags['clue.ship_painting'] === true) {
        return '输入日期密码打开保险箱';
      }
      return defaultPrompt;
    }
    if (id === STUDY_DESK_DRAWER_INTERACTABLE_ID) {
      if (
        flags['story.case_ready'] !== true &&
        flags['story.doctor_confessed'] === true &&
        flags['story.heard_recording'] === true &&
        (flags['story.safe_opened'] === true || flags['story.clock_repaired'] === true)
      ) {
        return '在书桌上整理证据';
      }
      return defaultPrompt;
    }
    return defaultPrompt;
  }

  private beginClockPuzzle(): void {
    if (this.clockPuzzle.isSolved()) {
      this.beginInspection(CLOCK_INTERACTABLE_ID);
      return;
    }
    this.openPuzzle('clock', this.clockPuzzle.open());
  }

  private beginSafePuzzle(): void {
    if (this.safePuzzle.isSolved()) {
      this.beginInspection(SAFE_INTERACTABLE_ID);
      return;
    }
    this.openPuzzle('safe', this.safePuzzle.open());
  }

  private openPuzzle(kind: 'clock' | 'safe', view: PuzzleView): void {
    if (
      this.dialogueOpen ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle
    ) {
      return;
    }

    this.activePuzzle = kind;
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    this.events.emit('puzzle.changed', { view });
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  private openClueJournal(): void {
    if (
      this.dialogueOpen ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle
    ) {
      return;
    }

    this.journalOpen = true;
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    this.emitClueJournal();
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  private emitClueJournal(): void {
    const store = useStoryStore.getState();
    this.events.emit('clues.changed', {
      view: buildClueJournalView({
        clues: content.clues,
        discoveredClueIds: store.discoveredClueIds,
        regionNames: this.regionNames,
        npcNames: this.npcNames,
      }),
    });
  }

  private openInventory(): void {
    if (
      this.dialogueOpen ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle
    ) {
      return;
    }

    this.inventoryOpen = true;
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    this.emitInventory();
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  private emitInventory(): void {
    const store = useStoryStore.getState();
    this.events.emit('inventory.changed', {
      view: buildInventoryView({
        items: content.items,
        flags: store.storyFlags,
        regionNames: this.regionNames,
        currentRegionId: this.currentRegionId,
      }),
    });
  }

  private setFlagWithItemNotice(key: string, value: StoryFlagValue): void {
    const prev = useStoryStore.getState().storyFlags[key];
    useStoryStore.getState().setStoryFlag(key, value);
    if (prev !== true && value === true) {
      const item = getItemByFlag(key);
      if (item) {
        this.events.emit('interaction.activated', {
          id: `item.${item.id}`,
          message: `已收入背包：${item.title}（按 B 查看）`,
        });
      }
    }
  }

  private beginInspection(id: string): void {
    if (
      this.dialogueOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle ||
      this.inspection.active
    ) {
      return;
    }

    this.inspectionOpen = true;
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    if (!this.inspection.open(id)) {
      this.inspectionOpen = false;
      this.player.requestPointerLock();
      return;
    }
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  private finishInspection(): void {
    if (!this.inspectionOpen) {
      return;
    }
    this.inspectionOpen = false;
    this.player.requestPointerLock();
  }

  private openDialogue(npcId: SceneNpcSpot['npcId'], spotId: string): void {
    if (
      this.dialogue.active ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle
    ) {
      return;
    }
    if (!this.dialogue.openForNpc(npcId, spotId)) {
      this.events.emit('interaction.activated', {
        id: spotId,
        message: '现在还不是说话的时候。',
      });
      return;
    }

    this.dialoguePointerLockRestore.cancel();
    this.dialogueOpen = true;
    this.sceneManager.setNpcTalking(npcId);
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  private finishDialogue(): void {
    if (!this.dialogueOpen) {
      return;
    }
    this.dialogueOpen = false;
    this.sceneManager.setNpcTalking(null);
    this.dialoguePointerLockRestore.restore();
  }

  /**
   * 一段对话结束（或玩家中途关掉）后推进出场阶段。
   * 这里只在玩家真正谈过之后点亮下一个角色的出场条件，
   * 选项里的 `met_*` 仍只表示「已见面」，不再兼作换位开关。
   */
  private handleConversationEnd(event: ConversationEndEvent): void {
    if (!event.completed) {
      return;
    }
    const store = useStoryStore.getState();
    // 午夜抉择只在最终选项上写入。只有写入后才结算结局，避免玩家在
    // 拒签分支中途关闭对话时被直接推进结局。
    const midnightChoice = store.storyFlags['choice.midnight'];
    if (midnightChoice === 'sign' || midnightChoice === 'refuse') {
      this.pendingEnding = true;
    }

    if (event.npcId === 'npc_housekeeper') {
      // 只听完台词但没做选择，不算完成见面，避免亚瑟提前出场。
      if (store.storyFlags['story.met_housekeeper'] !== true) {
        return;
      }
      if (store.storyFlags['story.arthur_called'] !== true) {
        store.setStoryFlag('story.arthur_called', true);
        this.events.emit('interaction.activated', {
          id: 'story.arthur_waiting',
          message: '客厅的壁炉亮着。亚瑟在那里等你。',
        });
        return;
      }
      // 在第二幕若玩家已问出霍尔太太的夜间搬运证词，转身离开时她也会主动把二楼钥匙塞给玩家。
      if (
        store.storyFlags['story.knows_coverup'] === true &&
        store.storyFlags['story.housekeeper_key'] !== true
      ) {
        store.setStoryFlag('story.evelyn_room_open', true);
        store.setStoryFlag('story.housekeeper_key', true);
        this.events.emit('interaction.activated', {
          id: 'item.item_housekeeper_key',
          message:
            '霍尔太太叫住转身欲走的你，把二楼伊芙琳卧室的钥匙塞进你手心（已收入背包，按 B 查看）。',
        });
      }
      return;
    }

    if (event.npcId === 'npc_arthur') {
      // 只听完开场白不算谈过，否则 B2 会被跳过且亚瑟在后续章节无法对话。
      if (store.storyFlags['story.met_arthur'] !== true) {
        return;
      }
      store.setStoryFlag('story.arthur_talked', true);
      if (store.storyFlags['story.met_doctor'] !== true) {
        store.setStoryFlag('story.met_doctor', true);
        this.events.emit('interaction.activated', {
          id: 'story.doctor_arrived',
          message: '格雷医生到了。他在门厅跺掉靴子上的泥。',
        });
      }
    }
  }

  /**
   * 午夜抉择落地后结算结局：按优先级命中第一个满足条件的结局，
   * 暂停玩家并交给 React 层播放演出。只结算一次。
   */
  private maybeShowEnding(): void {
    if (this.endingShown || this.destroyed) {
      return;
    }
    const flags = useStoryStore.getState().storyFlags;
    const definition = resolveEnding(flags, content.endings);
    if (!definition) {
      return;
    }
    const view = presentEnding(definition.id, flags);
    if (!view) {
      return;
    }

    this.endingShown = true;
    this.voiceAudio.stop();
    this.dialoguePointerLockRestore.cancel();
    this.player.setPaused(true);
    this.lastPrompt = null;
    this.events.emit('interaction.prompt', { text: null });
    this.events.emit('ending.changed', { view });
    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }

    if (this.started) {
      void this.persist();
    }

    if (document.pointerLockElement === this.canvas) {
      document.exitPointerLock();
    }

    this.destroyed = true;
    this.preloadGate.cancel();
    this.dialoguePointerLockRestore.cancel();
    this.voiceAudio.dispose();
    this.groundPathGuide.destroy();
    if (this.autosaveTimer !== null) {
      window.clearInterval(this.autosaveTimer);
      this.autosaveTimer = null;
    }

    document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
    document.removeEventListener('pointerlockerror', this.handlePointerLockError);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('resize', this.handleResize);
    window.removeEventListener('beforeunload', this.handleBeforeUnload);

    this.unsubscribeStory();
    this.player.dispose();
    this.hands.dispose();
    this.interaction.clear();
    this.nightSky.destroy();
    this.sceneManager.destroy();
    this.app.destroy();
  }

  private readonly handleUpdate = (dt: number): void => {
    if (this.destroyed) {
      return;
    }

    if (this.pendingEnding) {
      this.pendingEnding = false;
      this.maybeShowEnding();
    }

    this.player.update(dt);
    // 天穹跟随最终视点，避免远裁剪面切开偏离相机的球面而露出深色背景。
    this.nightSky.update();
    this.hands.update(dt);
    this.sceneManager.update(dt);
    // 门在 UI 打开时也继续合上，但不能把站在门边的玩家夹住。
    const feetPosition = this.player.getFeetPosition();
    this.doors.update(dt, feetPosition[0], feetPosition[2]);

    const modalOpen =
      this.dialogueOpen ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle !== null ||
      this.endingShown;
    this.groundPathGuide.update(
      feetPosition,
      this.currentRegionId,
      this.groundPathTargetRegionId,
      !modalOpen,
    );
    if (modalOpen) {
      return;
    }

    this.playerPosition.copy(this.player.camera.getPosition());
    const prompt = this.interaction.update(this.player.camera, this.playerPosition);
    if (prompt !== this.lastPrompt) {
      this.lastPrompt = prompt;
      this.events.emit('interaction.prompt', { text: prompt });
    }

    this.updateRegion();
    this.emitPlayerPose(dt);
  };

  private emitPlayerPose(dt: number): void {
    this.poseEmitElapsed += dt;
    if (this.poseEmitElapsed < POSE_EMIT_INTERVAL) {
      return;
    }
    this.poseEmitElapsed = 0;
    this.emitObjectiveMarker();

    const position = this.player.getFeetPosition();
    const rotation = this.player.getRotation();
    const prevPos = this.lastEmittedPosition;
    const prevYaw = this.lastEmittedYaw;
    if (prevPos !== null && prevYaw !== null) {
      const dx = position[0] - prevPos[0];
      const dy = position[1] - prevPos[1];
      const dz = position[2] - prevPos[2];
      const distSq = dx * dx + dy * dy + dz * dz;
      const yawDiff = Math.abs(rotation[0] - prevYaw);
      if (distSq < POSE_POSITION_EPSILON_SQ && yawDiff < POSE_YAW_EPSILON) {
        return;
      }
    }

    this.lastEmittedPosition = position;
    this.lastEmittedYaw = rotation[0];
    this.events.emit('player.position', {
      position,
      rotation,
    });
  }

  private updateObjectiveGuidance(flags: StoryFlags): void {
    this.objectiveGuidance = resolveObjectiveGuidance(
      flags,
      resolveActiveObjective(flags, content.quests),
      villaGreybox,
    );
    this.groundPathTargetRegionId = this.objectiveGuidance?.locationId ?? null;
  }

  private emitObjectiveMarker(): void {
    const guide = this.objectiveGuidance;
    const camera = this.player.camera;
    const target = guide?.target;
    if (!target || guide.locationId !== this.currentRegionId || !camera.camera) {
      this.events.emit('guidance.marker', { view: null });
      return;
    }
    this.guidePosition.set(...target.position);
    this.guideOffset.sub2(this.guidePosition, camera.getPosition());
    const projection = camera.camera.worldToScreen(this.guidePosition, this.guideProjection);
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (width <= 0 || height <= 0) return;
    this.events.emit('guidance.marker', {
      view: buildObjectiveMarker(
        target.id,
        target.label,
        projection.x / width * 100,
        projection.y / height * 100,
        this.guideOffset.dot(camera.forward) > 0,
        this.guideOffset.length(),
      ),
    });
  }

  private updateRegion(): void {
    const [x, y, z] = this.player.getFeetPosition();
    const region = findRegion(this.regions, x, y, z);
    // 门洞等不属于任何区域的缝隙里保持上一个区域，避免提示闪烁。
    if (!region || region.id === this.currentRegionId) {
      return;
    }
    this.currentRegionId = region.id;
    this.events.emit('region.changed', {
      regionId: region.id,
      name: region.name,
    });
    this.applyStoryProgress(region.id);
  }

  private applyStoryProgress(regionId: string): void {
    const store = useStoryStore.getState();
    const flags = store.storyFlags;

    if (regionId === 'villa_hall' && flags['story.arrived'] !== true) {
      store.setStoryFlag('story.arrived', true);
      store.setStoryFlag('story.has_letter', true);
      store.discoverClue('clue_evelyn_letter');
      this.events.emit('interaction.activated', {
        id: 'story.arrived',
        message: '门厅的座钟停在十一点五十五分。你口袋里的那封信忽然有了重量。',
      });
    }

    // 防卡关兜底：玩家已见过霍尔太太、却没走完她的对话时，进客厅照样能见到亚瑟。
    // 还没见过她时不放出亚瑟——B1 没有他的对话入口，只会生成一个无法交谈的 NPC。
    if (
      regionId === 'villa_parlor' &&
      flags['story.met_housekeeper'] === true &&
      flags['story.arthur_called'] !== true
    ) {
      store.setStoryFlag('story.arthur_called', true);
    }
  }

  private readonly handlePointerLockChange = (): void => {
    if (this.destroyed) {
      return;
    }

    // 结局面板需要鼠标操作；若锁定请求在面板出现后才落定，立刻释放。
    if (this.endingShown) {
      this.player.setPaused(true);
      if (document.pointerLockElement === this.canvas) {
        document.exitPointerLock();
      }
      return;
    }

    const paused = document.pointerLockElement !== this.canvas;
    if (
      this.dialogueOpen ||
      this.inspectionOpen ||
      this.journalOpen ||
      this.inventoryOpen ||
      this.activePuzzle
    ) {
      this.player.setPaused(true);
      return;
    }
    if (this.dialoguePointerLockRestore.handlePointerLockChange(!paused)) {
      this.player.setPaused(true);
      return;
    }
    if (!paused) {
      this.hasEntered = true;
    }
    this.player.setPaused(paused);
    this.events.emit('pause.changed', { paused });

    if (paused) {
      this.lastPrompt = null;
      this.events.emit('interaction.prompt', { text: null });
      void this.persist();
    }
  };

  private readonly handlePointerLockError = (): void => {
    if (this.destroyed) {
      return;
    }
    if (this.dialoguePointerLockRestore.active) {
      // 不弹暂停菜单：提示可以用鼠标点击画面重试锁定，避免打断刚结束的对话节奏。
      this.events.emit('interaction.activated', {
        id: 'pointer_lock_retry',
        message: POINTER_LOCK_RETRY_PROMPT,
      });
      return;
    }
    this.events.emit('pause.changed', { paused: true });
    this.events.emit('game.error', {
      message: '无法锁定鼠标，请点击继续游戏后重试。',
    });
  };

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    if (this.endingShown) {
      return;
    }
    if (this.activePuzzle) {
      if (!event.repeat && event.code === 'KeyE') {
        event.preventDefault();
        this.closePuzzle();
      }
      return;
    }
    if (this.journalOpen) {
      if (!event.repeat && event.code === 'KeyJ') {
        event.preventDefault();
        this.closeClueJournal();
      } else if (
        !event.repeat &&
        (event.code === 'KeyB' || event.code === 'KeyI')
      ) {
        event.preventDefault();
        this.switchToInventory();
      }
      return;
    }
    if (this.inventoryOpen) {
      if (
        !event.repeat &&
        (event.code === 'KeyB' || event.code === 'KeyI')
      ) {
        event.preventDefault();
        this.closeInventory();
      } else if (!event.repeat && event.code === 'KeyJ') {
        event.preventDefault();
        this.switchToClues();
      }
      return;
    }
    if (this.inspection.active) {
      if (!event.repeat && event.code === 'KeyE') {
        event.preventDefault();
        this.closeInspection();
      }
      return;
    }
    if (this.dialogue.active) {
      this.handleDialogueKey(event);
      return;
    }
    if (event.repeat) {
      return;
    }
    if (
      event.code === 'Escape' &&
      this.hasEntered &&
      document.pointerLockElement !== this.canvas
    ) {
      event.preventDefault();
      this.dialoguePointerLockRestore.cancel();
      this.events.emit('pause.changed', { paused: true });
      return;
    }
    if (event.code === 'KeyJ') {
      if (document.pointerLockElement !== this.canvas) {
        return;
      }
      event.preventDefault();
      this.openClueJournal();
      return;
    }
    if (event.code === 'KeyB' || event.code === 'KeyI') {
      if (document.pointerLockElement !== this.canvas) {
        return;
      }
      event.preventDefault();
      this.openInventory();
      return;
    }
    if (event.code !== 'KeyE') {
      return;
    }
    if (document.pointerLockElement !== this.canvas) {
      return;
    }
    if (this.interaction.interact()) {
      this.hands.triggerInteract();
    }
  };

  private handleDialogueKey(event: KeyboardEvent): void {
    if (event.repeat) {
      return;
    }

    if (event.code === 'Escape') {
      event.preventDefault();
      this.dialoguePointerLockRestore.holdEscape();
      this.dialogue.close();
      return;
    }

    const view = this.dialogue.view();
    if (!view) {
      return;
    }

    if (
      event.code === 'KeyE' ||
      event.code === 'Enter' ||
      event.code === 'Space'
    ) {
      event.preventDefault();
      if (view.canContinue) {
        this.dialogue.advance();
      } else if (view.choices.length === 1) {
        const only = view.choices[0];
        if (only) {
          this.dialogue.choose(only.id);
        }
      }
      return;
    }

    const digit = /^Digit([1-9])$/.exec(event.code);
    if (!digit) {
      return;
    }
    const index = Number(digit[1]) - 1;
    const choice = view.canContinue ? undefined : view.choices[index];
    if (choice) {
      event.preventDefault();
      this.dialogue.choose(choice.id);
    }
  }

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (event.code === 'Escape') {
      this.dialoguePointerLockRestore.releaseEscape();
    }
  };

  private readonly handleResize = (): void => {
    this.app.resizeCanvas();
  };

  private readonly handleBeforeUnload = (): void => {
    void this.persist();
  };

  private async persist(): Promise<void> {
    if (this.destroyed || !this.hasEntered) {
      return;
    }

    this.save.currentSceneId = this.sceneId;
    this.save.player.position = this.player.getPosition();
    this.save.player.rotation = this.player.getRotation();

    const story = useStoryStore.getState();
    this.save.storyFlags = { ...story.storyFlags };
    this.save.discoveredClueIds = [...story.discoveredClueIds];
    this.save.completedPuzzleIds = [...story.completedPuzzleIds];
    this.save.completedQuestIds = [...story.completedQuestIds];
    this.save.npcStates = { ...story.npcStates };
    this.save.choices = { ...story.choices };

    try {
      await this.saveManager.writeSave(this.save);
    } catch (error) {
      this.events.emit('game.error', { message: '本地存档写入失败。' });
      console.error('保存进度失败', error);
    }
  }
}

function findRegion(
  regions: readonly SceneRegion[],
  x: number,
  y: number,
  z: number,
): SceneRegion | null {
  for (const region of regions) {
    for (const volume of region.volumes) {
      if (
        x >= volume.min[0] &&
        x <= volume.max[0] &&
        y >= volume.min[1] &&
        y < volume.max[1] &&
        z >= volume.min[2] &&
        z <= volume.max[2]
      ) {
        return region;
      }
    }
  }
  return null;
}

function isSavedPositionValid(
  save: SaveData,
  collision: CollisionWorld,
): boolean {
  const [x, eyeY, z] = save.player.position;
  const feetY = eyeY - EYE_HEIGHT;
  const ground = collision.groundHeight(x, z, feetY);
  return (
    ground !== null &&
    Math.abs(ground - feetY) < 0.05 &&
    collision.isStandable(x, z, feetY, PLAYER_RADIUS)
  );
}

function placeAtSpawn(save: SaveData, spawn: SceneSpawn): void {
  const position: Vec3Tuple = [
    spawn.position[0],
    spawn.position[1] + EYE_HEIGHT,
    spawn.position[2],
  ];
  save.player.position = position;
  save.player.rotation = [spawn.yaw, 0, 0];
}
