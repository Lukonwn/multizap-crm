import type { PrismaClient, RadarSettings } from '@multizap/database';

/** Configuração global (linha única criada no primeiro uso, com os valores iniciais do plano). */
export async function getSettings(prisma: PrismaClient): Promise<RadarSettings> {
  return prisma.radarSettings.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default' },
  });
}

export async function updateSettings(
  prisma: PrismaClient,
  patch: Partial<Omit<RadarSettings, 'id' | 'updatedAt'>>,
): Promise<RadarSettings> {
  return prisma.radarSettings.upsert({
    where: { id: 'default' },
    update: patch,
    create: { id: 'default', ...patch },
  });
}
