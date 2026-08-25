import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from 'vscode-languageclient/node';

let client: LanguageClient | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const serverModule = context.asAbsolutePath(path.join('dist', 'server.js'));

  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6019'] },
    },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [{ scheme: 'file', language: 'l4d2-vscript' }],
    synchronize: {
      configurationSection: 'l4d2VScript',
      fileEvents: vscode.workspace.createFileSystemWatcher('**/*.{nut,gnut}'),
    },
    outputChannelName: 'L4D2 VScript',
  };

  client = new LanguageClient('l4d2VScript', 'L4D2 VScript', serverOptions, clientOptions);

  context.subscriptions.push(
    vscode.commands.registerCommand('l4d2VScript.restartServer', async () => {
      if (!client) return;
      await client.restart();
      void vscode.window.showInformationMessage('L4D2 VScript language server restarted.');
    }),
    vscode.commands.registerCommand('l4d2VScript.showApiStats', async () => {
      if (!client) return;
      const stats = await client.sendRequest<Record<string, unknown>>('l4d2VScript/apiStats');
      const lines = [
        `Engine API generated on ${stats.generated}`,
        '',
        `Global functions      ${stats.globals}`,
        `Classes               ${stats.classes} (${stats.classMethods} methods)`,
        `Constants             ${stats.constants}`,
        `Script hooks          ${stats.hooks}`,
        `DirectorOptions keys  ${stats.directorOptions}`,
        `Game events           ${stats.gameEvents}`,
        `Entity classnames     ${stats.entities}`,
        `Indexed script files  ${stats.indexedFiles}`,
      ];
      const document = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'plaintext' });
      await vscode.window.showTextDocument(document, { preview: true });
    }),
  );

  await client.start();
}

export async function deactivate(): Promise<void> {
  await client?.stop();
  client = undefined;
}
