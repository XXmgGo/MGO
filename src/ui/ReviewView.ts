import { ButtonComponent, Component, ItemView, MarkdownRenderer, Notice, TFile, WorkspaceLeaf, setIcon, type ViewStateResult } from 'obsidian';
import { Rating, State } from 'ts-fsrs';
import type { Card } from '../data/types';
import { VIEW_ICON_NAME, VIEW_TYPE_REVIEW, isInPlaceImageCard, toHardBreaks } from '../data/constants';
import { resolveQuizAnswer, resolveQuizKind } from '../data/cardText';
import { openCardSource } from './cardSource';
import { resolveAudioSrc } from './audioSrc';

type FSRSFlashcardsPlugin = import('../plugin/main').FSRSFlashcardsPlugin;

type SwipeDirection = 'left' | 'right' | 'up' | 'down' | null;
const SWIPE_THRESHOLD = 60;
const LEARN_AHEAD_MS = 30 * 60 * 1000;
const REQUEUE_GAP = 4;

/** 复习时选项的键位：Q W E R T Y U I O P 依次对应第 1〜10 个选项。 */
const QUIZ_KEYS = 'QWERTYUIOP';

function quizKeyLabel(index: number): string {
    return QUIZ_KEYS[index] ?? String(index + 1);
}

export class ReviewView extends ItemView {
    private plugin: FSRSFlashcardsPlugin;
    private queue: Card[] = [];
    private deckName: string | null = null;
    private reviewMode = '复习・按计划';
    private started = false;
    private active = false;
    private currentCardIndex = 0;
    private undoButton: HTMLElement | null = null;
    private state: 'question' | 'answer' = 'question';
    private isInPlaceImage = false;
    private activeInPlaceView: 'question' | 'answer' = 'question';
    private cardContainer: HTMLElement;
    private frontEl: HTMLElement;
    private backEl: HTMLElement;
    private answerContainer: HTMLElement;
    private inplaceIndicatorEl: HTMLElement;
    private controlsContainer: HTMLElement;
    private showAnswerButton: ButtonComponent;
    private renderComponent: Component = new Component();
    private typeinContainer: HTMLElement;
    private typeinInput: HTMLInputElement;
    private typeinFeedback: HTMLElement;
    private typeinCheckBtn: ButtonComponent;
    private quizContainer: HTMLElement;
    private quizOptions: string[] = [];
    private quizCorrectIndex = -1;
    private skipButton: ButtonComponent;
    private readingGroups: { rows: HTMLElement[]; answer: number }[] = [];
    private readingPicks: (number | null)[] = [];
    private quizAnswered = false;
    private quizCorrect = false;
    private quizSkipped = false;
    private reviewShell: HTMLElement | null = null;
    private topbarEl: HTMLElement | null = null;
    private visibleCounter: HTMLElement | null = null;
    private progressFill: HTMLElement | null = null;
    private moreMenu: HTMLElement | null = null;
    private menuOutsideHandler: ((evt: MouseEvent) => void) | null = null;
    private cardHeaderEl: HTMLElement | null = null;
    private audioBtn: HTMLElement | null = null;
    private audioPlayer: HTMLAudioElement | null = null;
    private audioHint: HTMLElement | null = null;
    private audioHintDivider: HTMLElement | null = null;
    private audioAutoPlayed = false;

    private gestureStartX = 0;
    private gestureStartY = 0;
    private gestureCurrentX = 0;
    private gestureCurrentY = 0;
    private isGesturing = false;
    private boundHandlers: Array<{ target: EventTarget; type: string; handler: EventListener }> = [];

    constructor(leaf: WorkspaceLeaf, plugin: FSRSFlashcardsPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    getViewType(): string { return VIEW_TYPE_REVIEW; }

    getDisplayText(): string { return this.deckName ?? '复习'; }

    getIcon(): string { return VIEW_ICON_NAME; }

    async setState(state: unknown, _result: ViewStateResult): Promise<void> {
        const s = (state ?? {}) as { deckName?: string; mode?: string };
        if (typeof s.deckName === 'string') this.deckName = s.deckName;
        if (typeof s.mode === 'string') this.reviewMode = s.mode;
    }

    async onOpen(): Promise<void> {
        this.containerEl.addClass('fsrs-review-view');
        this.registerDomEvent(document, 'keydown', (evt: KeyboardEvent) => this.handleKeyPress(evt));
        this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => {
            this.active = leaf === this.leaf;
        }));
        if (!this.started) this.renderIdleState();
    }

    /** 由插件打开标签页后调用，注入本次复习队列。 */
    start(queue: Card[], deckName?: string, modeLabel = '复习・按计划'): void {
        this.queue = queue;
        this.deckName = deckName || null;
        this.reviewMode = modeLabel;
        this.currentCardIndex = 0;
        this.buriedStack = [];
        this.started = true;
        this.active = true;
        this.renderComponent = new Component();
        this.contentEl.empty();
        this.setupUI();
        void this.showNextCard();
        const header = this.leaf as unknown as { tabHeaderInnerTitleEl?: HTMLElement };
        header.tabHeaderInnerTitleEl?.setText?.(this.deckName ?? '复习');
    }

    async onClose(): Promise<void> {
        this.stopAudio();
        this.closeMoreMenu();
        for (const { target, type, handler } of this.boundHandlers) {
            target.removeEventListener(type, handler);
        }
        this.boundHandlers = [];
        this.renderComponent.unload();
        this.contentEl.empty();
        this.plugin.refreshDashboardView();
    }

    /** 结束复习：把这个标签页关掉。 */
    private finish(): void {
        this.leaf.detach();
    }

    private renderIdleState(): void {
        const box = this.contentEl.createDiv({ cls: 'fsrs-review-idle' });
        box.createEl('h3', { text: '复习标签页' });
        box.createEl('p', { text: '从 MGO 仪表盘选择一个牌组开始复习。' });
    }

    private setupUI() {
        const container = this.contentEl.createDiv({ cls: 'fsrs-review-container' });
        this.reviewShell = container;

        // 顶栏：关闭 · 牌组 · 模式 · 进度 · 原文 · 更多
        const topbar = container.createDiv({ cls: 'fsrs-review-topbar' });
        this.topbarEl = topbar;

        const closeBtn = topbar.createDiv({ cls: 'fsrs-review-icon-btn fsrs-review-close', attr: { 'aria-label': '结束复习' } });
        setIcon(closeBtn, 'x');
        closeBtn.addEventListener('click', () => this.finish());

        const deckEl = topbar.createDiv({ cls: 'fsrs-review-deck', text: this.deckName ?? '复习中' });
        deckEl.addEventListener('click', () => this.showCardInfo());
        topbar.createSpan({ cls: 'fsrs-review-mode', text: this.reviewMode });

        topbar.createDiv({ cls: 'fsrs-review-topbar-spacer' });
        this.visibleCounter = topbar.createDiv({ cls: 'fsrs-review-counter' });
        const progress = topbar.createDiv({ cls: 'fsrs-review-progress' });
        this.progressFill = progress.createDiv({ cls: 'fsrs-review-progress-fill' });

        const refreshBtn = topbar.createDiv({ cls: 'fsrs-review-icon-btn', attr: { 'aria-label': '刷新全部卡片（R）' } });
        setIcon(refreshBtn, 'refresh-cw');
        refreshBtn.addEventListener('click', () => void this.refreshAllCards());

        const sourceBtn = topbar.createDiv({ cls: 'fsrs-review-icon-btn', attr: { 'aria-label': '打开原文笔记' } });
        setIcon(sourceBtn, 'file-text');
        sourceBtn.addEventListener('click', () => void this.openCardSource());

        const moreBtn = topbar.createDiv({ cls: 'fsrs-review-icon-btn fsrs-review-more', attr: { 'aria-label': '更多操作' } });
        setIcon(moreBtn, 'more-vertical');
        moreBtn.addEventListener('click', (evt: MouseEvent) => {
            evt.stopPropagation();
            this.toggleMoreMenu();
        });

        // 中部：卡片
        const body = container.createDiv({ cls: 'fsrs-review-body' });

        this.cardContainer = body.createDiv({ cls: 'fsrs-review-card' });
        this.cardContainer.setCssProps({ '--fsrs-card-font-size': `${this.plugin.settings.fontSize}px` });

        const header = this.cardContainer.createDiv({ cls: 'fsrs-card-header' });
        this.cardHeaderEl = header;

        const contextEl = header.createDiv({ cls: 'fsrs-card-context' });
        contextEl.addEventListener('click', () => void this.openCardSource());
        const firstCard = this.getCurrentCard();
        if (firstCard.context) {
            contextEl.setText(firstCard.context);
            contextEl.setAttribute('title', firstCard.context);
        } else {
            contextEl.addClass('fsrs-card-context-hidden');
        }

        // 卡片右上角的语音入口：播放这张卡的 audio 属性
        this.audioBtn = header.createDiv({
            cls: 'fsrs-card-audio-btn',
            attr: { role: 'button', tabindex: '0', 'aria-label': '播放语音' },
        });
        setIcon(this.audioBtn, 'volume-2');
        this.audioBtn.hide();
        this.audioBtn.addEventListener('click', (evt: MouseEvent) => {
            evt.stopPropagation();
            this.toggleAudio();
        });
        this.audioBtn.addEventListener('keydown', (evt: KeyboardEvent) => {
            if (evt.key !== 'Enter' && evt.key !== ' ') return;
            evt.preventDefault();
            this.toggleAudio();
        });

        this.frontEl = this.cardContainer.createDiv({ cls: 'fsrs-card-front' });
        this.quizContainer = this.cardContainer.createDiv({ cls: 'fsrs-quiz' });
        this.quizContainer.hide();
        this.answerContainer = this.cardContainer.createDiv({ cls: 'fsrs-card-answer' });
        this.answerContainer.hide();
        this.answerContainer.createEl('hr');
        this.backEl = this.answerContainer.createDiv({ cls: 'fsrs-card-back' });
        this.inplaceIndicatorEl = this.cardContainer.createDiv({ cls: 'fsrs-inplace-indicator' });
        this.inplaceIndicatorEl.hide();

        this.typeinContainer = body.createDiv({ cls: 'fsrs-typein-container' });

        // 底栏：显示答案 / 评级按钮 + 快捷键提示
        const footer = container.createDiv({ cls: 'fsrs-review-footer' });
        const bottomControlsContainer = footer.createDiv({ cls: 'fsrs-bottom-controls' });

        this.showAnswerButton = new ButtonComponent(bottomControlsContainer)
            .setButtonText('显示答案')
            .setCta()
            .onClick(() => this.showAnswer());
        this.showAnswerButton.buttonEl.addClass('fsrs-show-answer-btn');
        this.showAnswerButton.buttonEl.createEl('kbd', { text: '空格键', cls: 'fsrs-show-answer-kbd' });

        this.skipButton = new ButtonComponent(bottomControlsContainer)
            .setButtonText('跳过')
            .onClick(() => this.skipCurrentCard());
        this.skipButton.buttonEl.addClass('fsrs-skip-btn');

        this.controlsContainer = bottomControlsContainer.createDiv({ cls: 'fsrs-review-controls' });
        this.controlsContainer.hide();

        const hints = footer.createDiv({ cls: 'fsrs-review-hints' });
        const editHint = hints.createSpan({ cls: 'fsrs-review-hint', attr: { 'aria-label': '编辑此卡片' } });
        editHint.createEl('kbd', { text: 'E' });
        editHint.createSpan({ text: ' 编辑' });
        editHint.addEventListener('click', () => void this.openCardSource());

        hints.createSpan({ cls: 'fsrs-review-hint-divider', text: '·' });

        const refreshHint = hints.createSpan({ cls: 'fsrs-review-hint', attr: { 'aria-label': '刷新全部卡片' } });
        refreshHint.createEl('kbd', { text: 'R' });
        refreshHint.createSpan({ text: ' 刷新' });
        refreshHint.addEventListener('click', () => void this.refreshAllCards());

        this.audioHintDivider = hints.createSpan({ cls: 'fsrs-review-hint-divider', text: '·' });
        this.audioHintDivider.hide();

        this.audioHint = hints.createSpan({ cls: 'fsrs-review-hint', attr: { 'aria-label': '播放语音' } });
        this.audioHint.createEl('kbd', { text: 'A' });
        this.audioHint.createSpan({ text: ' 发音' });
        this.audioHint.addEventListener('click', () => this.toggleAudio());
        this.audioHint.hide();

        hints.createSpan({ cls: 'fsrs-review-hint-divider', text: '·' });

        this.undoButton = hints.createSpan({ cls: 'fsrs-review-hint', attr: { 'aria-label': '撤销上次评分' } });
        this.undoButton.createEl('kbd', { text: '⌘' + 'Z' });
        this.undoButton.createSpan({ text: ' 撤销' });
        this.undoButton.addEventListener('click', () => this.undoRating());

        hints.createSpan({ cls: 'fsrs-review-hint-divider', text: '·' });

        const escHint = hints.createSpan({ cls: 'fsrs-review-hint' });
        escHint.createEl('kbd', { text: 'Esc' });
        escHint.createSpan({ text: ' 结束复习' });
        escHint.addEventListener('click', () => this.finish());
        this.typeinContainer.hide();

        this.typeinInput = this.typeinContainer.createEl('input', {
            cls: 'fsrs-typein-input',
            attr: { type: 'text', placeholder: '输入答案...', autocomplete: 'off', spellcheck: 'false' },
        });
        this.typeinFeedback = this.typeinContainer.createDiv({ cls: 'fsrs-typein-feedback' });
        this.typeinFeedback.hide();

        this.typeinInput.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.typeinCheckBtn.buttonEl.click();
            }
        });

        this.typeinCheckBtn = new ButtonComponent(this.typeinContainer)
            .setButtonText('检查')
            .setCta()
            .onClick(() => {
                const card = this.getCurrentCard();
                const typed = this.typeinInput.value.trim();
                const correct = (card.kind === 'input' ? (card.answer ?? card.back) : card.back).trim();
                if (!typed) return;

                const exactMatch = typed.toLowerCase() === correct.toLowerCase();
                const keywordMatch = !exactMatch && correct.toLowerCase().split(/\s+/).some(word =>
                    word.length > 3 && typed.toLowerCase().includes(word.toLowerCase())
                );

                this.typeinFeedback.empty();
                this.typeinFeedback.show();
                this.typeinInput.disabled = true;
                this.typeinCheckBtn.setDisabled(true);

                if (exactMatch) {
                    this.typeinFeedback.createSpan({ text: '回答正确', cls: 'fsrs-typein-correct' });
                } else if (keywordMatch) {
                    this.typeinFeedback.createSpan({ text: '接近正确', cls: 'fsrs-typein-partial' });
                } else {
                    this.typeinFeedback.createSpan({ text: '回答错误', cls: 'fsrs-typein-wrong' });
                }
                this.typeinFeedback.createEl('p', { text: `正确答案：${correct}`, cls: 'fsrs-typein-answer' });

                this.createControlButtons();
                this.state = 'answer';
                this.controlsContainer.show();
                this.showAnswerButton.buttonEl.hide();
                this.answerContainer.show();
                this.autoPlayOnReveal();
            });
        this.typeinCheckBtn.buttonEl.addClass('fsrs-typein-check-btn');

        const addHandler = (target: EventTarget, type: string, handler: EventListener) => {
            target.addEventListener(type, handler);
            this.boundHandlers.push({ target, type, handler });
        };
        addHandler(this.cardContainer, 'pointerdown', (e: Event) => this.onGestureStart(e as PointerEvent));
        addHandler(this.cardContainer, 'pointermove', (e: Event) => this.onGestureMove(e as PointerEvent));
        addHandler(this.cardContainer, 'pointerup', (e: Event) => this.onGestureEnd(e as PointerEvent));
        addHandler(this.cardContainer, 'pointerleave', (e: Event) => this.onGestureEnd(e as PointerEvent));
        this.updateUndoButton();
    }

    private updateChrome() {
        const total = this.queue.length;
        const answered = this.currentCardIndex;
        if (this.visibleCounter) this.visibleCounter.setText(`${answered} / ${total}`);
        if (this.progressFill) {
            this.progressFill.style.width = total > 0 ? `${Math.round((answered / total) * 100)}%` : '0%';
        }
    }

    private showCardInfo() {
        const data = this.getCurrentCard().fsrsData;
        if (!data) { new Notice('这是一张新卡片。'); return; }
        const info = `稳定性：${data.stability.toFixed(2)}\n难度：${data.difficulty.toFixed(2)}\n复习次数：${data.reps}\n遗忘次数：${data.lapses}\n到期日：${data.due.toLocaleDateString()}`;
        new Notice(info, 10000);
    }

    /** 打开这张卡片的原文笔记，并滚动到卡片块的位置。 */
    private async openCardSource(): Promise<void> {
        this.closeMoreMenu();
        const card = this.getCurrentCard();
        if (!card) return;
        await openCardSource(this.app, card);
    }

    /**
     * 重新读取本次会话涉及的每一篇原文笔记，把整个队列里的卡片内容换成最新的。
     * 对不上号（卡片已被改掉/删掉）的按「同文件同位置」兜底，仍在队列里占位。
     */
    private async refreshAllCards(): Promise<void> {
        if (this.queue.length === 0) return;
        const dm = this.plugin.dataManager;

        const files = new Map<string, TFile>();
        for (const card of this.queue) {
            if (files.has(card.filePath)) continue;
            const file = this.app.vault.getAbstractFileByPath(card.filePath);
            if (file instanceof TFile) files.set(card.filePath, file);
        }
        if (files.size === 0) {
            new Notice('找不到卡片对应的原文笔记。');
            return;
        }

        const oldPools = new Map<string, Card[]>();
        for (const path of files.keys()) {
            oldPools.set(path, dm.getAllCards().filter((c) => c.filePath === path));
        }
        const oldIndexById = new Map<string, number>();
        for (const pool of oldPools.values()) {
            pool.forEach((card, index) => oldIndexById.set(card.id, index));
        }

        for (const file of files.values()) await dm.updateFile(file);
        dm.recalculateAllDeckStats();

        const freshByFile = new Map<string, Card[]>();
        for (const card of dm.getAllCards()) {
            const list = freshByFile.get(card.filePath);
            if (list) list.push(card); else freshByFile.set(card.filePath, [card]);
        }

        let missing = 0;
        for (let i = 0; i < this.queue.length; i++) {
            const card = this.queue[i];
            const pool = freshByFile.get(card.filePath) ?? [];
            if (pool.length === 0) { missing++; continue; }
            const oldIndex = oldIndexById.get(card.id);
            const next = pool.find((c) => c.id === card.id)
                ?? pool.find((c) => c.front === card.front && c.back === card.back)
                ?? (oldIndex !== undefined ? pool[Math.min(oldIndex, pool.length - 1)] : undefined)
                ?? pool[0];
            this.queue[i] = next;
        }

        this.plugin.refreshDashboardView();
        new Notice(missing > 0
            ? `已刷新 ${files.size} 篇笔记（${missing} 张卡在原文里已找不到）`
            : `已刷新 ${files.size} 篇笔记的卡片`);
        void this.showNextCard();
    }

    private toggleMoreMenu() {
        if (this.moreMenu) { this.closeMoreMenu(); return; }
        const menu = (this.topbarEl ?? this.reviewShell ?? this.contentEl).createDiv({ cls: 'fsrs-review-more-menu' });
        const item = (label: string, fn: () => void) => {
            const el = menu.createDiv({ cls: 'fsrs-review-more-item', text: label });
            el.addEventListener('click', () => { this.closeMoreMenu(); fn(); });
        };
        item('打开原文笔记', () => void this.openCardSource());
        item('撤销上次评分', () => this.undoRating());
        item('结束复习', () => this.finish());
        this.moreMenu = menu;
        const closeOnOutside = (evt: MouseEvent) => {
            if (!this.moreMenu) {
                document.removeEventListener('click', closeOnOutside);
                this.menuOutsideHandler = null;
                return;
            }
            if (!this.moreMenu.contains(evt.target as Node)) this.closeMoreMenu();
        };
        this.menuOutsideHandler = closeOnOutside;
        window.setTimeout(() => document.addEventListener('click', closeOnOutside), 0);
    }

    private closeMoreMenu() {
        this.moreMenu?.remove();
        this.moreMenu = null;
        if (this.menuOutsideHandler) {
            document.removeEventListener('click', this.menuOutsideHandler);
            this.menuOutsideHandler = null;
        }
    }

    private onGestureStart(e: PointerEvent) {
        if (this.state !== 'answer') return;
        this.isGesturing = true;
        this.gestureStartX = e.clientX;
        this.gestureStartY = e.clientY;
        this.gestureCurrentX = e.clientX;
        this.gestureCurrentY = e.clientY;
    }

    private onGestureMove(e: PointerEvent) {
        if (!this.isGesturing || this.state !== 'answer') return;
        this.gestureCurrentX = e.clientX;
        this.gestureCurrentY = e.clientY;

        const dx = this.gestureCurrentX - this.gestureStartX;
        const dy = this.gestureCurrentY - this.gestureStartY;

        if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
            this.cardContainer.setCssProps({
                '--fsrs-swipe-dx': `${dx * 0.4}px`,
                '--fsrs-swipe-dy': `${dy * 0.2}px`,
                '--fsrs-swipe-rot': `${dx * 0.02}deg`,
            });
            const direction = this.getSwipeDirection(dx, dy);
            this.cardContainer.removeClass('fsrs-swipe-left', 'fsrs-swipe-right', 'fsrs-swipe-up', 'fsrs-swipe-down');
            if (direction) {
                this.cardContainer.addClass(`fsrs-swipe-${direction}`);
            }
        }
    }

    private onGestureEnd(e: PointerEvent) {
        if (!this.isGesturing) return;
        this.isGesturing = false;

        const dx = this.gestureCurrentX - this.gestureStartX;
        const dy = this.gestureCurrentY - this.gestureStartY;
        const direction = this.getSwipeDirection(dx, dy);

        this.cardContainer.setCssProps({ '--fsrs-swipe-dx': '', '--fsrs-swipe-dy': '', '--fsrs-swipe-rot': '' });
        this.cardContainer.removeClass('fsrs-swipe-left', 'fsrs-swipe-right', 'fsrs-swipe-up', 'fsrs-swipe-down');

        if (!direction || this.state !== 'answer') {
            if (e.type === 'pointerup' && this.isInPlaceImage && this.state === 'answer' && Math.hypot(dx, dy) < 10) {
                this.toggleInPlaceView();
            }
            return;
        }

        const ratingMap: Record<string, Rating> = {
            left: Rating.Again,
            down: Rating.Hard,
            right: Rating.Good,
            up: Rating.Easy,
        };

        const rating = ratingMap[direction];
        if (rating !== undefined) {
            this.handleRating(rating);
        }
    }

    private getSwipeDirection(dx: number, dy: number): SwipeDirection {
        if (Math.abs(dx) < SWIPE_THRESHOLD && Math.abs(dy) < SWIPE_THRESHOLD) return null;

        if (Math.abs(dx) >= Math.abs(dy)) {
            return dx < 0 ? 'left' : 'right';
        } else {
            return dy < 0 ? 'up' : 'down';
        }
    }

    private createControlButtons() {
        this.controlsContainer.empty();
        this.controlsContainer.show();
        const card = this.getCurrentCard();
        const intervals = this.plugin.dataManager.getNextReviewIntervals(card);

        const ratings: Array<{ text: string; rating: Exclude<Rating, Rating.Manual>; cls: string }> = [
            { text: '重来', rating: Rating.Again, cls: 'fsrs-rating-again' },
            { text: '困难', rating: Rating.Hard, cls: 'fsrs-rating-hard' },
            { text: '良好', rating: Rating.Good, cls: 'fsrs-rating-good' },
            { text: '简单', rating: Rating.Easy, cls: 'fsrs-rating-easy' },
        ];

        const suggested = this.quizAnswered && !this.quizSkipped
            ? (this.quizCorrect ? Rating.Good : Rating.Again)
            : null;
        for (const { text, rating, cls } of ratings) {
            const btn = new ButtonComponent(this.controlsContainer)
                .onClick(() => this.handleRating(rating));
            btn.buttonEl.addClass(cls);
            if (rating === suggested) btn.buttonEl.addClass('fsrs-rating-suggested');
            btn.buttonEl.createSpan({ text, cls: 'fsrs-rating-text' });
            btn.buttonEl.createEl('small', { text: intervals[rating], cls: 'fsrs-interval-hint' });
        }
    }

    /** 暂时跳过当前卡：把它挪到本轮队尾，不记评分、不计入 FSRS。 */
    private skipCurrentCard(): void {
        const card = this.getCurrentCard();
        if (!card) return;
        if (this.queue.length - this.currentCardIndex <= 1) {
            new Notice('这是本轮最后一张，稍后再跳过吧');
            return;
        }
        this.queue.splice(this.currentCardIndex, 1);
        this.queue.push(card);
        void this.showNextCard();
    }

    private async showNextCard() {
        if (this.currentCardIndex >= this.queue.length) { this.showCompletionScreen(); return; }

        this.answerContainer.hide();
        this.controlsContainer.hide();

        this.state = 'question';
        this.audioAutoPlayed = false;
        const card = this.getCurrentCard();
        const kind = card.kind ?? resolveQuizKind(undefined, card.options, card.answer);
        const isTyped = card.type === 'typein' || kind === 'input';
        this.isInPlaceImage = !isTyped && isInPlaceImageCard(card);
        this.activeInPlaceView = 'question';

        if (this.isInPlaceImage) {
            this.cardContainer.addClass('fsrs-card-inplace');
        } else {
            this.cardContainer.removeClass('fsrs-card-inplace');
        }
        this.inplaceIndicatorEl.hide();

        this.closeMoreMenu();
        this.updateChrome();

        this.frontEl.empty();
        this.backEl.empty();
        this.resetQuiz();

        const contextEl = this.cardContainer.querySelector('.fsrs-card-context') as HTMLElement;
        if (contextEl) {
            if (card.context) {
                contextEl.setText(card.context);
                contextEl.setAttribute('title', card.context);
                contextEl.removeClass('fsrs-card-context-hidden');
            } else {
                contextEl.addClass('fsrs-card-context-hidden');
                contextEl.removeAttribute('title');
            }
        }

        this.frontEl.show();
        await MarkdownRenderer.render(this.app, toHardBreaks(card.front), this.frontEl, card.filePath, this.renderComponent);
        await MarkdownRenderer.render(this.app, toHardBreaks(card.back), this.backEl, card.filePath, this.renderComponent);
        this.renderQuiz(card);
        this.syncAudioUi(card);

        if (isTyped) {
            this.showAnswerButton.buttonEl.hide();
            this.typeinContainer.show();
            this.typeinInput.value = '';
            this.typeinInput.disabled = false;
            this.typeinCheckBtn.setDisabled(false);
            this.typeinFeedback.empty();
            this.typeinFeedback.hide();
            this.typeinInput.focus();
        } else {
            this.showAnswerButton.buttonEl.show();
            this.typeinContainer.hide();
        }
    }

    /** 卡片切换时同步语音入口：audio 能解析出播放地址才显示小喇叭和「A 发音」提示。 */
    private syncAudioUi(card: Card): void {
        this.stopAudio();
        const hasAudio = Boolean(resolveAudioSrc(this.app, card.audio));
        if (this.audioBtn) {
            if (hasAudio) this.audioBtn.show(); else this.audioBtn.hide();
        }
        if (this.audioHint) {
            if (hasAudio) this.audioHint.show(); else this.audioHint.hide();
        }
        if (this.audioHintDivider) {
            if (hasAudio) this.audioHintDivider.show(); else this.audioHintDivider.hide();
        }
        this.cardHeaderEl?.classList.toggle('is-empty', !card.context && !hasAudio);
    }

    private stopAudio(): void {
        if (this.audioPlayer) {
            try { this.audioPlayer.pause(); } catch { /* 元素可能已被卸载 */ }
            this.audioPlayer = null;
        }
        if (this.audioBtn) {
            this.audioBtn.removeClass('is-playing');
            setIcon(this.audioBtn, 'volume-2');
            this.audioBtn.setAttribute('aria-label', '播放语音');
        }
    }

    /** 播放 / 停止当前卡片的语音。 */
    private toggleAudio(): void {
        const url = resolveAudioSrc(this.app, this.getCurrentCard()?.audio);
        if (!url) return;
        if (this.audioPlayer) { this.stopAudio(); return; }
        this.startAudio(url, false);
    }

    /** 显示答案后自动播放这张卡的语音（一张卡只自动播一次；手动播过就不再插）。 */
    private autoPlayOnReveal(): void {
        if (this.audioAutoPlayed) return;
        this.audioAutoPlayed = true;
        if (this.plugin.settings.autoPlayAudio === false) return;
        if (this.audioPlayer) return;
        const url = resolveAudioSrc(this.app, this.getCurrentCard()?.audio);
        if (!url) return;
        this.startAudio(url, true);
    }

    /** silent = 自动播放失败时不弹提示（浏览器可能拦截没有手势的播放）。 */
    private startAudio(url: string, silent: boolean): void {
        const win = this.contentEl.ownerDocument.defaultView ?? window;
        const audio = new win.Audio(url);
        this.audioPlayer = audio;
        if (this.audioBtn) {
            this.audioBtn.addClass('is-playing');
            setIcon(this.audioBtn, 'pause');
            this.audioBtn.setAttribute('aria-label', '停止播放');
        }
        audio.addEventListener('ended', () => { if (this.audioPlayer === audio) this.stopAudio(); });
        audio.addEventListener('error', () => {
            if (this.audioPlayer !== audio) return;
            this.stopAudio();
            if (!silent) new Notice('音频加载失败');
        });
        try {
            const started = audio.play() as Promise<void> | undefined;
            if (started && typeof started.catch === 'function') {
                started.catch(() => {
                    if (this.audioPlayer !== audio) return;
                    this.stopAudio();
                    if (!silent) new Notice('无法播放这段音频');
                });
            }
        } catch {
            this.stopAudio();
            if (!silent) new Notice('无法播放这段音频');
        }
    }

    private resetQuiz(): void {
        this.quizOptions = [];
        this.quizCorrectIndex = -1;
        this.readingGroups = [];
        this.readingPicks = [];
        this.quizAnswered = false;
        this.quizCorrect = false;
        this.quizSkipped = false;
        this.quizContainer.empty();
        this.quizContainer.hide();
    }

    /** 卡片带 options + answer 时，把选项渲染成可点的选择题。 */
    private renderQuiz(card: Card): void {
        if (card.type === 'typein' || card.type === 'cloze' || this.isInPlaceImage) return;
        const options = card.options ?? [];
        const kind = card.kind ?? resolveQuizKind(undefined, options, card.answer);
        if (kind === 'reading') {
            this.renderReading(card);
            return;
        }
        if (kind !== 'choice') return;
        const correctIndex = resolveQuizAnswer(card.answer, options);
        if (correctIndex === null) return;

        this.quizOptions = options;
        this.quizCorrectIndex = correctIndex;
        this.quizContainer.empty();
        this.quizContainer.show();

        const list = this.quizContainer.createDiv({ cls: 'fsrs-quiz-options' });
        options.forEach((option, index) => {
            const letter = quizKeyLabel(index);
            const row = list.createDiv({
                cls: 'fsrs-quiz-option',
                attr: { role: 'button', tabindex: '0', 'aria-label': `选项 ${index + 1}（按键 ${letter}）` },
            });
            row.createSpan({ cls: 'fsrs-quiz-key', text: letter });
            row.createSpan({ cls: 'fsrs-quiz-text', text: option });
            row.addEventListener('click', () => this.answerQuiz(index));
            row.addEventListener('keydown', (evt: KeyboardEvent) => {
                if (evt.key !== 'Enter' && evt.key !== ' ') return;
                evt.preventDefault();
                this.answerQuiz(index);
            });
        });
    }

    /** 阅读理解大题：一段文章 + 多个四选一小问。 */
    private renderReading(card: Card): void {
        const questions = card.questions ?? [];
        if (questions.length === 0) return;
        this.readingGroups = [];
        this.readingPicks = questions.map(() => null);
        this.quizContainer.empty();
        this.quizContainer.show();

        questions.forEach((q, gi) => {
            const group = this.quizContainer.createDiv({ cls: 'fsrs-quiz-reading-group' });
            group.createDiv({ cls: 'fsrs-quiz-reading-no', text: q.no });
            const list = group.createDiv({ cls: 'fsrs-quiz-options' });
            const rows = q.options.map((option, oi) => {
                const row = list.createDiv({
                    cls: 'fsrs-quiz-option',
                    attr: { role: 'button', tabindex: '0', 'aria-label': `第 ${q.no} 题 选项 ${oi + 1}` },
                });
                row.createSpan({ cls: 'fsrs-quiz-key', text: String(oi + 1) });
                row.createSpan({ cls: 'fsrs-quiz-text', text: option });
                row.addEventListener('click', () => this.pickReading(gi, oi));
                row.addEventListener('keydown', (evt: KeyboardEvent) => {
                    if (evt.key !== 'Enter' && evt.key !== ' ') return;
                    evt.preventDefault();
                    this.pickReading(gi, oi);
                });
                return row;
            });
            this.readingGroups.push({ rows, answer: q.answer });
        });
    }

    private pickReading(gi: number, oi: number): void {
        if (this.state !== 'question' || this.quizAnswered) return;
        this.readingPicks[gi] = oi;
        this.readingGroups[gi]?.rows.forEach((row, index) => {
            row.classList.toggle('is-selected', index === oi);
        });
        if (this.readingPicks.every((pick) => pick !== null)) this.answerReading(false);
    }

    private answerReading(skipped: boolean): void {
        if (this.state !== 'question' || this.quizAnswered) return;
        this.quizAnswered = true;
        this.quizSkipped = skipped;
        let correct = 0;
        this.readingGroups.forEach((group, gi) => {
            const pick = this.readingPicks[gi];
            group.rows.forEach((row, oi) => {
                row.classList.add('is-locked');
                row.setAttribute('aria-disabled', 'true');
                if (oi === group.answer) row.classList.add('is-correct');
                if (!skipped && pick === oi && oi !== group.answer) row.classList.add('is-wrong');
            });
            if (!skipped && pick === group.answer) correct++;
        });
        this.quizCorrect = !skipped && correct === this.readingGroups.length;
        const feedback = this.quizContainer.createDiv({ cls: 'fsrs-quiz-feedback' });
        if (skipped) {
            feedback.setText('已显示答案');
            feedback.addClass('is-skipped');
        } else {
            feedback.setText(`答对 ${correct} / ${this.readingGroups.length}`);
            feedback.addClass(this.quizCorrect ? 'is-correct' : 'is-wrong');
        }
        this.revealAnswer();
    }

    /** index < 0 表示不改答案、直接显示答案。 */
    private answerQuiz(index: number): void {
        if (this.state !== 'question' || this.quizCorrectIndex < 0 || this.quizAnswered) return;
        const skipped = index < 0;
        this.quizAnswered = true;
        this.quizSkipped = skipped;
        this.quizCorrect = !skipped && index === this.quizCorrectIndex;

        Array.from(this.quizContainer.querySelectorAll('.fsrs-quiz-option')).forEach((el, i) => {
            el.classList.add('is-locked');
            el.setAttribute('aria-disabled', 'true');
            if (i === this.quizCorrectIndex) el.classList.add('is-correct');
            if (!skipped && i === index && i !== this.quizCorrectIndex) el.classList.add('is-wrong');
        });

        const feedback = this.quizContainer.createDiv({ cls: 'fsrs-quiz-feedback' });
        if (skipped) {
            feedback.setText(`已显示答案：${quizKeyLabel(this.quizCorrectIndex)}`);
            feedback.addClass('is-skipped');
        } else if (this.quizCorrect) {
            feedback.setText('回答正确');
            feedback.addClass('is-correct');
        } else {
            feedback.setText(`回答错误，正确答案：${quizKeyLabel(this.quizCorrectIndex)}`);
            feedback.addClass('is-wrong');
        }
        this.revealAnswer();
    }

    private showAnswer() {
        if (this.state === 'answer') return;
        if (this.readingGroups.length > 0 && !this.quizAnswered) {
            this.answerReading(true);
            return;
        }
        if (this.quizCorrectIndex >= 0 && !this.quizAnswered) {
            this.answerQuiz(-1);
            return;
        }
        this.revealAnswer();
    }

    private revealAnswer() {
        if (this.state === 'answer') return;
        this.createControlButtons();
        this.state = 'answer';
        this.showAnswerButton.buttonEl.hide();
        this.controlsContainer.show();

        if (this.isInPlaceImage) {
            this.frontEl.hide();
            this.answerContainer.show();
            this.activeInPlaceView = 'answer';
            this.inplaceIndicatorEl.setText('答案（点击可回看问题）');
            this.inplaceIndicatorEl.show();
        } else {
            this.frontEl.show();
            this.answerContainer.show();
            this.inplaceIndicatorEl.hide();
        }
        this.autoPlayOnReveal();
    }

    private toggleInPlaceView() {
        if (!this.isInPlaceImage || this.state !== 'answer') return;

        if (this.activeInPlaceView === 'answer') {
            this.activeInPlaceView = 'question';
            this.frontEl.show();
            this.answerContainer.hide();
            this.inplaceIndicatorEl.setText('问题（点击查看答案）');
        } else {
            this.activeInPlaceView = 'answer';
            this.frontEl.hide();
            this.answerContainer.show();
            this.inplaceIndicatorEl.setText('答案（点击可回看问题）');
        }
    }

    private buriedStack: Array<{ cardId: string; siblings: Card[] }> = [];

    private handleRating(rating: Rating) {
        const card = this.getCurrentCard();
        this.plugin.dataManager.updateCard(card, rating);
        const data = card.fsrsData;
        if (data && (data.state === State.Learning || data.state === State.Relearning)
            && data.due.getTime() - Date.now() <= LEARN_AHEAD_MS) {
            const at = Math.min(this.queue.length, this.currentCardIndex + 1 + REQUEUE_GAP);
            this.queue.splice(at, 0, card);
        }

        if (this.plugin.settings.burySiblings) {
            const siblings: Card[] = [];
            for (let i = this.queue.length - 1; i > this.currentCardIndex; i--) {
                if (this.plugin.dataManager.areSiblings(card, this.queue[i])) {
                    siblings.push(this.queue[i]);
                    this.queue.splice(i, 1);
                }
            }
            if (siblings.length > 0) {
                this.buriedStack.push({ cardId: card.id, siblings });
            }
        }

        this.currentCardIndex++;
        this.updateUndoButton();
        void this.showNextCard();
    }

    private undoRating() {
        if (this.currentCardIndex === 0 || !this.plugin.dataManager.canUndo()) return;
        const card = this.plugin.dataManager.undoLastRating();
        if (!card) return;
        this.currentCardIndex--;
        const duplicate = this.queue.indexOf(card, this.currentCardIndex + 1);
        if (duplicate > this.currentCardIndex) this.queue.splice(duplicate, 1);

        if (this.buriedStack.length > 0 && this.buriedStack[this.buriedStack.length - 1].cardId === card.id) {
            const entry = this.buriedStack.pop();
            if (entry) {
                this.queue.push(...entry.siblings);
            }
        }

        this.updateUndoButton();
        void this.showNextCard();
    }

    private updateUndoButton() {
        if (!this.undoButton) return;
        const canUndo = this.currentCardIndex > 0 && this.plugin.dataManager.canUndo();
        if (canUndo) {
            this.undoButton.removeClass('fsrs-review-hint-disabled');
        } else {
            this.undoButton.addClass('fsrs-review-hint-disabled');
        }
    }

    private showCompletionScreen() {
        this.contentEl.empty();
        const container = this.contentEl.createDiv({ cls: 'fsrs-completion-screen' });
        container.createEl('h2', { text: '干得漂亮！' });
        const uniqueCards = new Set(this.queue.map((card) => card.id)).size;
        const repeats = this.queue.length - uniqueCards;
        const repeatText = repeats > 0 ? `（含 ${repeats} 次学习重测）` : '';
        container.createEl('p', { text: `你已完成 ${uniqueCards} 张卡片${repeatText}。` });
        new ButtonComponent(container).setButtonText('结束复习').setCta().onClick(() => this.finish());
    }

    private handleKeyPress(evt: KeyboardEvent) {
        if (!this.active) return;
        if (evt.key === 'Escape') {
            this.finish();
            return;
        }

        const typing = evt.target instanceof HTMLInputElement || evt.target instanceof HTMLTextAreaElement;
        if (typing) return;
        // 选项键位优先于 E（查看源码）/ R（刷新）等全局快捷键：作答前 Q W E R … 直接选选项。
        if (this.state === 'question' && this.quizCorrectIndex >= 0 && !this.quizAnswered
            && !evt.ctrlKey && !evt.metaKey && !evt.altKey) {
            const index = evt.key.length === 1 ? QUIZ_KEYS.indexOf(evt.key.toUpperCase()) : -1;
            if (index >= 0 && index < this.quizOptions.length) {
                evt.preventDefault();
                this.answerQuiz(index);
                return;
            }
        }
        if (evt.key.toLowerCase() === 'e' && !evt.shiftKey && !evt.altKey && !evt.ctrlKey && !evt.metaKey) {
            evt.preventDefault();
            void this.openCardSource();
            return;
        }
        if (evt.key.toLowerCase() === 'r' && !evt.shiftKey && !evt.altKey && !evt.ctrlKey && !evt.metaKey) {
            evt.preventDefault();
            void this.refreshAllCards();
            return;
        }
        if (evt.key.toLowerCase() === 'a' && !evt.shiftKey && !evt.altKey && !evt.ctrlKey && !evt.metaKey) {
            if (this.getCurrentCard()?.audio) {
                evt.preventDefault();
                this.toggleAudio();
                return;
            }
        }
        if (evt.key.toLowerCase() === 'z' && !evt.shiftKey && !evt.altKey) {
            evt.preventDefault();
            this.undoRating();
            return;
        }

        if (this.state === 'question') {
            if (evt.key === ' ' || evt.key === 'Enter') {
                evt.preventDefault();
                this.showAnswer();
            }
            return;
        }

        if (this.state === 'answer') {
            if (this.isInPlaceImage && (evt.key === ' ' || evt.key === 'Enter' || evt.key === 'p' || evt.key === 'f')) {
                evt.preventDefault();
                this.toggleInPlaceView();
                return;
            }
            switch (evt.key) {
                case '1':
                    evt.preventDefault();
                    this.handleRating(Rating.Again);
                    break;
                case '2':
                    evt.preventDefault();
                    this.handleRating(Rating.Hard);
                    break;
                case '3':
                    evt.preventDefault();
                    this.handleRating(Rating.Good);
                    break;
                case '4':
                    evt.preventDefault();
                    this.handleRating(Rating.Easy);
                    break;
            }
        }
    }

    private getCurrentCard(): Card { return this.queue[this.currentCardIndex]; }
}
