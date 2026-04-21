import * as vscode from 'vscode';
import * as path from 'path';
import type { ChildProcess } from 'child_process';
const createPlayer = require('play-sound') as (opts?: { players?: string[] }) => {
    play: (filePath: string, options: Record<string, unknown>, cb: (err: Error | null) => void) => ChildProcess;
};

type SoundName = 'damage' | 'heal' | 'victory' | 'fatal';

const CONFIG_SECTION = 'goofyCodeHealthSounds';

class BackgroundAudioEngine {
    private readonly files: Record<SoundName, string>;
    private readonly output = vscode.window.createOutputChannel('Goofy Code Health Sounds');
    private readonly player = createPlayer({
        players: ['mpg123', 'afplay', 'powershell', 'cmdmp3', 'aplay', 'play'],
    });
    private readonly selectedPlayer: string;

    constructor(extensionPath: string) {
        this.files = {
            damage: path.join(extensionPath, 'media', 'damage.mp3'),
            heal: path.join(extensionPath, 'media', 'heal.mp3'),
            victory: path.join(extensionPath, 'media', 'victory.mp3'),
            fatal: path.join(extensionPath, 'media', 'fatal.mp3'),
        };

        this.selectedPlayer = pickPlayerByPlatform();
        this.output.appendLine(`Using player: ${this.selectedPlayer}`);
    }

    play(soundName: SoundName, volume: number): void {
        const filePath = this.files[soundName];
        const options = buildPlayerOptions(this.selectedPlayer, volume);

        this.player.play(filePath, options, (error: Error | null) => {
            if (!error) {
                return;
            }
            this.output.appendLine(`Failed to play ${soundName} (${filePath}) via ${this.selectedPlayer}: ${error.message}`);
        });
    }

    dispose(): void {
        this.output.dispose();
    }
}

function pickPlayerByPlatform(): string {
    if (process.platform === 'darwin') {
        return 'afplay';
    }

    if (process.platform === 'win32') {
        return 'powershell';
    }

    return 'mpg123';
}

function buildPlayerOptions(player: string, volume: number): Record<string, unknown> {
    const clampedVolume = clampVolume(volume);

    if (player === 'mpg123') {
        const scale = Math.max(1, Math.round(clampedVolume * 32768));
        return {
            player,
            mpg123: ['-q', '-f', String(scale)],
        };
    }

    if (player === 'afplay') {
        return {
            player,
            afplay: ['-v', clampedVolume.toFixed(2)],
        };
    }

    return { player };
}

export function activate(context: vscode.ExtensionContext): void {
    const audioEngine = new BackgroundAudioEngine(context.extensionPath);
    context.subscriptions.push(audioEngine);

    const testCommand = vscode.commands.registerCommand('goofyCodeHealthSounds.testDamage', () => {
        playIfEnabled(audioEngine, 'damage');
    });

    let lastAudibleIssueCount = countIssues();
    let mostRecentSaveAt = 0;
    let diagnosticsTimer: NodeJS.Timeout | undefined;

    const saveDisposable = vscode.workspace.onDidSaveTextDocument(() => {
        mostRecentSaveAt = Date.now();
    });

    const diagnosticsDisposable = vscode.languages.onDidChangeDiagnostics((event) => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const onSaveOnly = config.get<boolean>('diagnosticsOnSaveOnly', true);
        const debounceMs = Math.max(0, config.get<number>('diagnosticsDebounceMs', 1200));
        const now = Date.now();

        if (onSaveOnly) {
            const saveWindowMs = 4000;
            if (mostRecentSaveAt === 0 || now - mostRecentSaveAt > saveWindowMs) {
                return;
            }
        }

        if (diagnosticsTimer) {
            clearTimeout(diagnosticsTimer);
        }

        diagnosticsTimer = setTimeout(() => {
            const currentIssueCount = countIssues();

            if (currentIssueCount > lastAudibleIssueCount) {
                playIfEnabled(audioEngine, 'damage');
            } else if (lastAudibleIssueCount > 0 && currentIssueCount === 0) {
                playIfEnabled(audioEngine, 'heal');
            }

            lastAudibleIssueCount = currentIssueCount;
        }, debounceMs);
    });

    const trackedTerminalRuns = new Map<vscode.Terminal, string>();

    const terminalStartDisposable = vscode.window.onDidStartTerminalShellExecution((event) => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const enableTerminalRunSounds = config.get<boolean>('terminalRunSounds.enabled', true);
        if (!enableTerminalRunSounds) {
            return;
        }

        const commandLine = event.execution.commandLine.value;
        if (!isLikelyRunCommand(commandLine)) {
            return;
        }

        trackedTerminalRuns.set(event.terminal, commandLine);
    });

    const terminalEndDisposable = vscode.window.onDidEndTerminalShellExecution((event) => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const enableTerminalRunSounds = config.get<boolean>('terminalRunSounds.enabled', true);
        if (!enableTerminalRunSounds) {
            return;
        }

        if (!trackedTerminalRuns.has(event.terminal)) {
            return;
        }
        trackedTerminalRuns.delete(event.terminal);

        if (event.exitCode === 0) {
            playIfEnabled(audioEngine, 'victory');
            return;
        }

        if (typeof event.exitCode === 'number' && event.exitCode !== 0) {
            playIfEnabled(audioEngine, 'fatal');
        }
    });

    const terminalCloseDisposable = vscode.window.onDidCloseTerminal((terminal) => {
        const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
        const enableTerminalRunSounds = config.get<boolean>('terminalRunSounds.enabled', true);
        if (!enableTerminalRunSounds) {
            return;
        }

        if (!trackedTerminalRuns.has(terminal)) {
            return;
        }
        trackedTerminalRuns.delete(terminal);

        const code = terminal.exitStatus?.code;
        if (code === 0) {
            playIfEnabled(audioEngine, 'victory');
            return;
        }

        if (typeof code === 'number' && code !== 0) {
            playIfEnabled(audioEngine, 'fatal');
        }
    });

    context.subscriptions.push(
        testCommand,
        saveDisposable,
        diagnosticsDisposable,
        terminalStartDisposable,
        terminalEndDisposable,
        terminalCloseDisposable
    );
}

export function deactivate(): void {}

function playIfEnabled(engine: BackgroundAudioEngine, sound: SoundName): void {
    const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
    const enabled = config.get<boolean>('enabled', true);
    if (!enabled) {
        return;
    }

    const volume = clampVolume(config.get<number>('volume', 0.8));
    engine.play(sound, volume);
}

function clampVolume(value: number): number {
    if (!Number.isFinite(value)) {
        return 0.8;
    }
    if (value < 0) {
        return 0;
    }
    if (value > 1) {
        return 1;
    }
    return value;
}

function countIssues(): number {
    let total = 0;

    for (const [, diagnostics] of vscode.languages.getDiagnostics()) {
        for (const diagnostic of diagnostics) {
            if (
                diagnostic.severity === vscode.DiagnosticSeverity.Error ||
                diagnostic.severity === vscode.DiagnosticSeverity.Warning
            ) {
                total += 1;
            }
        }
    }

    return total;
}

function isLikelyRunCommand(commandLine: string): boolean {
    const command = commandLine.toLowerCase();

    if (command.includes('python') || command.includes('.py') || command.includes('pytest')) {
        return true;
    }

    if (command.includes('node ') || command.includes('npm run') || command.includes('npm test')) {
        return true;
    }

    if (command.includes('yarn test') || command.includes('pnpm test') || command.includes('vitest') || command.includes('jest')) {
        return true;
    }

    if (command.includes('go run') || command.includes('cargo run') || command.includes('dotnet run') || command.includes('java ')) {
        return true;
    }

    return false;
}