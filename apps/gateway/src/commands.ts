import type { GatewayCommand } from '@multizap/shared';
import type { SessionManager } from './session/manager';
import type { CampaignSender } from './campaigns/sender';
import type { ReplySender } from './inbox/reply-sender';
import type { DeliverySender } from './inbox/delivery-sender';
import type { RadarPublisher } from './radar/publisher';

/** Executa um comando recebido da API pela fila. */
export async function handleCommand(
  manager: SessionManager,
  sender: CampaignSender,
  cmd: GatewayCommand,
  replies?: ReplySender,
  deliveries?: DeliverySender,
  radar?: RadarPublisher,
): Promise<void> {
  switch (cmd.type) {
    case 'start-pairing':
      return manager.startPairing(
        cmd.accountId,
        cmd.method,
        cmd.method === 'pairing-code' ? cmd.phoneE164 : undefined,
      );
    case 'cancel-pairing':
      return manager.cancelPairing(cmd.accountId);
    case 'reconnect':
      return manager.reconnect(cmd.accountId);
    case 'stop':
      return manager.stop(cmd.accountId);
    case 'remove':
      return manager.remove(cmd.accountId);
    case 'send-campaign-message':
      return sender.send(cmd.recipientId);
    case 'send-reply':
      return replies?.send(cmd.messageId);
    case 'send-delivery':
      return deliveries?.send(cmd.deliveryId);
    case 'send-radar-post':
      return radar?.send(cmd.postId);
    case 'radar-sync-groups':
      return radar?.syncGroups(cmd.accountId);
    case 'radar-resolve-channel':
      return radar?.resolveChannel(cmd.destinationId);
    case 'send-presence':
      return manager.sendPresence(cmd.accountId, cmd.jid, cmd.state);
  }
}
