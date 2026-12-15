import { Command } from 'commander';
import { resolveControllerHome } from '../../effects/controller-home';
import { listExternalPluginRegistrations } from '../../runtime/plugins/external-registration';
import { syncControllerPluginRegistry } from '../../runtime/plugins/store';
import {
  readControllerPluginTrustPolicy,
  trustExternalPluginRepository,
  untrustExternalPluginRepository,
} from '../../runtime/plugins/catalog-trust';
import {
  externalPluginListItem,
  installOfficialPlugin,
  installTrustedExternalPlugin,
  officialPluginCatalogEntry,
  officialPluginCatalogItems,
  trustedExternalPluginCatalogEntry,
} from '../../runtime/plugins/official-plugin-catalog';

export {
  externalPluginListItem,
  installOfficialPlugin,
  installTrustedExternalPlugin,
  installerNextSteps,
  officialPluginCatalogEntry,
  officialPluginCatalogItems,
  officialPluginLifecycleLockKey,
  pluginCatalogCompatibility,
  registrationFrom,
  resolveOfficialPluginPackageRoot,
  trustedExternalPluginCatalogEntry,
  withOfficialPluginLifecycleLock,
  type RegistryEntry,
} from '../../runtime/plugins/official-plugin-catalog';

interface CliOptions {
  json?: boolean;
  controllerHome?: string;
  refresh?: boolean;
  catalog?: string;
}

export function buildPluginCommand(): Command {
  const root = new Command('plugin').description('Discover and install trusted Forge plugins');
  root
    .command('catalog')
    .description('List official plugins')
    .option('--json', 'Output JSON')
    .action((o: CliOptions) => {
      const items = officialPluginCatalogItems();
      if (o.json)
        console.log(JSON.stringify({ schemaVersion: 1, platform: process.platform, plugins: items }, null, 2));
      else
        for (const x of items) {
          console.log(
            `${x.id}\t${x.version}\t${x.compatible ? 'compatible' : `incompatible (${x.reason})`}\t${x.name}`,
          );
        }
    });
  root
    .command('list')
    .description('List installed external plugins')
    .option('--json', 'Output JSON')
    .option('--controller-home <path>', 'Override Controller Home')
    .option('--refresh', 'Probe controller-scoped providers')
    .action((o: CliOptions) => {
      const home = resolveControllerHome(o.controllerHome);
      if (o.refresh) syncControllerPluginRegistry(home);
      const items = listExternalPluginRegistrations(home)
        .filter((r) => r.exposure !== 'provider')
        .map((r) => externalPluginListItem(home, r));
      if (o.json) console.log(JSON.stringify({ schemaVersion: 1, plugins: items }, null, 2));
      else if (!items.length) console.log('No external Forge plugins installed.');
      else
        for (const x of items) {
          console.log(
            `${x.pluginId}\t${x.version}\t${x.enabled ? 'enabled' : 'disabled'}\t${'healthScope' in x ? 'repository-context-required' : ((x.health as { state?: string })?.state ?? 'unknown')}`,
          );
        }
    });
  const trust = root
    .command('trust')
    .description('Manage exact third-party plugin repository trust in Controller Home');
  trust
    .command('list')
    .option('--json', 'Output JSON')
    .option('--controller-home <path>', 'Override Controller Home')
    .action((o: CliOptions) => {
      const policy = readControllerPluginTrustPolicy(resolveControllerHome(o.controllerHome));
      if (o.json) console.log(JSON.stringify(policy, null, 2));
      else for (const repository of policy.trustedRepositories) console.log(repository);
    });
  trust
    .command('add <repository-url>')
    .option('--controller-home <path>', 'Override Controller Home')
    .action((repository: string, o: CliOptions) => {
      const policy = trustExternalPluginRepository(resolveControllerHome(o.controllerHome), repository);
      console.log(
        `Trusted exact plugin repository: ${policy.trustedRepositories.find((entry) => entry === new URL(repository).toString()) ?? repository}`,
      );
    });
  trust
    .command('remove <repository-url>')
    .option('--controller-home <path>', 'Override Controller Home')
    .action((repository: string, o: CliOptions) => {
      untrustExternalPluginRepository(resolveControllerHome(o.controllerHome), repository);
      console.log(`Removed plugin repository trust: ${repository}`);
    });
  root
    .command('install <plugin-id>')
    .description(
      'Install/update a pinned plugin from the first-party catalog or an explicitly trusted external catalog',
    )
    .option('--json', 'Output JSON')
    .option('--controller-home <path>', 'Override Controller Home')
    .option('--catalog <path>', 'External catalog file; every repository must already be explicitly trusted')
    .action((id: string, o: CliOptions) => {
      const home = resolveControllerHome(o.controllerHome);
      const entry = o.catalog ? trustedExternalPluginCatalogEntry(id, o.catalog, home) : officialPluginCatalogEntry(id);
      if (!entry)
        throw new Error(o.catalog ? `PLUGIN_NOT_IN_TRUSTED_CATALOG: ${id}` : `PLUGIN_NOT_IN_OFFICIAL_CATALOG: ${id}`);
      const result = o.catalog ? installTrustedExternalPlugin(id, o.catalog, home) : installOfficialPlugin(id, home);
      if (o.json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(
          `Installed ${entry.name} ${entry.version} (${(result.health as { state?: string })?.state ?? 'unknown'}).`,
        );
        for (const step of (result.nextSteps as string[] | undefined) ?? []) console.log(`- ${step}`);
      }
    });
  return root;
}
