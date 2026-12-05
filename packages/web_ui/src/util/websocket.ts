import * as lib from "@clusterio/lib";
import packageJson from "../../package.json";
import * as WebPlugin from "../BaseWebPlugin";
import { HostPairingSubscriber } from "./host_pairing";

const { logFilter } = lib;

function rolesHavePermission(roles: lib.AccountRole[] | null, permission: lib.PermissionName) {
	return (roles ?? []).some(
		role => role.permissions.includes("core.admin") || role.permissions.includes(permission)
	);
}

type accountHandler = (account: lib.AccountDetails) => void;
type hostHandler = (hostDetails: lib.HostDetails) => void;
type instanceHandler = (instanceDetails: lib.InstanceDetails) => void;
type saveListHandler = (saveListEvent: lib.SaveDetails) => void;
type modPackHandler = (modPack: lib.ModPack) => void;
type modInfoHandler = (modInfo: lib.ModInfo) => void;
type userHandler = (rawUser: lib.UserDetails) => void;
type logHandler = (info: lib.LogEntry) => void;

/**
 * Connector for control connection to controller
 * @private
 */
export class ControlConnector extends lib.WebSocketClientConnector {
	token: string | null = null;

	register() {
		if (!this.token) {
			throw new Error("Token not set");
		}

		this.logger.verbose("Connector | registering control");
		this.sendHandshake(
			new lib.MessageRegisterControl(
				new lib.RegisterControlData(
					this.token,
					packageJson.version,
				)
			)
		);
	}
}

/**
 * Handles running the control
 *
 * Connects to the controller over WebSocket and sends commands to it.
 * @static
 */
export class Control extends lib.Link {
	/** Flag indicating the connection is in the process of logging out. */
	loggingOut: boolean = false;
	/** Name of the account this control link is connected as. */
	accountName: string | null = null;
	/** Roles of the account this control link is connected as. */
	accountRoles: lib.AccountRole[] | null = null;

	public hooks = new WebPlugin.WebHooks(this.logger);
	/** @deprecated Only holds plugins using the class export, use loadedPlugins and hooks instead */
	public plugins = new Map<string, WebPlugin.BaseWebPlugin>();
	public loadedPlugins = new Map<string, lib.PluginWebEnvInfo>();
	public inputComponents = new Map<string, WebPlugin.InputComponent>();
	public extensionComponents: Partial<WebPlugin.ExtensionComponents> = {};
	public pageActions: Partial<WebPlugin.PageActions> = {};
	public loginForms: WebPlugin.PluginLoginForm[] = [];
	public pages: WebPlugin.PluginPage[] = [];

	/** Updates not handled by the subscription service */
	accountUpdateHandlers: accountHandler[] = [];
	logHandlers: Map<lib.LogFilter, logHandler[]> = new Map();

	/** Updates handled by the subscription service */
	systems = new lib.MapSubscriber(lib.SystemInfoUpdateEvent, this);
	hosts = new lib.MapSubscriber(lib.HostUpdatesEvent, this);
	hostPairings = new HostPairingSubscriber(this, () => rolesHavePermission(this.accountRoles, "core.host.approve"));
	instances = new lib.MapSubscriber(lib.InstanceDetailsUpdatesEvent, this);
	saves = new lib.MapSubscriber(lib.InstanceSaveDetailsUpdatesEvent, this);
	modPacks = new lib.MapSubscriber(lib.ModPackUpdatesEvent, this);
	mods = new lib.MapSubscriber(lib.ModUpdatesEvent, this);
	users = new lib.MapSubscriber(lib.UserUpdatesEvent, this);
	roles = new lib.MapSubscriber(lib.RoleUpdatesEvent, this);
	notes = new lib.MapSubscriber(lib.NoteUpdatesEvent, this);

	/** Cache for factorio versions to avoid repeat calls to the controller */
	factorioVersions = new lib.ValueCache(this.requestFactorioVersions.bind(this));

	/** Cache for the latest factorio release channels to avoid repeat calls to the controller */
	latestReleases = new lib.ValueCache(this.requestLatestReleases.bind(this));

	declare connector: ControlConnector;

	constructor(
		logger: lib.Logger,
		connector: ControlConnector,
		public pluginInfos = new Map<string, lib.PluginWebEnvInfo>(),
		/** Key of the plugin set this interface was loaded against */
		public pluginSetKey = "",
	) {
		super(logger, connector);

		this.connector.on("connect", data => {
			this.accountName = data.account.name;
			this.accountRoles = data.account.roles;
			this.emitAccountUpdate();
			this.updateLogSubscriptions().catch(err => this.logger.error(
				`Unexpected error updating log subscriptions:\n${err.stack}`
			));
		});

		this.connector.on("close", () => {
			this.accountName = null;
			this.accountRoles = null;
			this.emitAccountUpdate();
		});

		for (let event of ["connect", "drop", "resume", "close"] as const) {
			this.connector.on(event, () => this.hooks.controllerConnectionEvent.invoke(event));
		}

		this.handle(lib.AccountUpdateEvent, this.handleAccountUpdateEvent.bind(this));
		this.handle(lib.LogMessageEvent, this.handleLogMessageEvent.bind(this));
		this.handle(lib.DebugWsMessageEvent, this.handleDebugWsMessageEvent.bind(this));
	}

	requestFactorioVersions() {
		return this.send(new lib.FactorioVersionsRequest());
	}

	requestLatestReleases() {
		return this.send(new lib.LatestReleasesRequest());
	}

	async handleAccountUpdateEvent(event: lib.AccountUpdateEvent) {
		this.accountRoles = event.roles??null;
		this.emitAccountUpdate();
	}

	emitAccountUpdate() {
		for (let handler of this.accountUpdateHandlers) {
			handler({
				name: this.accountName!,
				roles: this.accountRoles!,
			});
		}
	}

	onAccountUpdate(handler: accountHandler) {
		this.accountUpdateHandlers.push(handler);
	}

	offAccountUpdate(handler: accountHandler) {
		let index = this.accountUpdateHandlers.lastIndexOf(handler);
		if (index === -1) {
			throw new Error("Given handler is not registered for account update");
		}
		this.accountUpdateHandlers.splice(index, 1);
	}

	async handleLogMessageEvent(event: lib.LogMessageEvent) {
		let info = event.info;

		for (let [filter, handlers] of this.logHandlers) {
			if (logFilter(filter)(info)) {
				for (let handler of handlers) {
					handler(info);
				}
			}
		}
	}

	async onLog(filter: lib.LogFilter, handler: logHandler) {
		let handlers = this.logHandlers.get(filter);
		if (!handlers) {
			handlers = [];
			this.logHandlers.set(filter, handlers);
		}

		handlers.push(handler);

		if (handlers.length === 1) {
			await this.updateLogSubscriptions();
		}
	}

	async offLog(filter: lib.LogFilter, handler: logHandler) {
		let handlers = this.logHandlers.get(filter);
		if (!handlers || !handlers.length) {
			throw new Error("No handlers for the given filter exists");
		}

		let index = handlers.lastIndexOf(handler);
		if (index === -1) {
			throw new Error("Given handler is not registered for the filter");
		}

		handlers.splice(index, 1);
		if (!handlers.length) {
			this.logHandlers.delete(filter);
			await this.updateLogSubscriptions();
		}
	}

	async updateLogSubscriptions() {
		if (!this.connector.connected) {
			return;
		}

		let all = false;
		let controller = false;
		let hostIds: number[] = [];
		let instanceIds: number[] = [];

		for (let filter of this.logHandlers.keys()) {
			if (filter.all) { all = true; }
			if (filter.controller) { controller = true; }
			for (let hostId of filter.hostIds || []) {
				if (!hostIds.includes(hostId)) {
					hostIds.push(hostId);
				}
			}
			for (let instanceId of filter.instanceIds || []) {
				if (!instanceIds.includes(instanceId)) {
					instanceIds.push(instanceId);
				}
			}
		}

		await this.send(new lib.LogSetSubscriptionsRequest(all, controller, hostIds, instanceIds, undefined));
	}

	async handleDebugWsMessageEvent(message: lib.DebugWsMessageEvent) {
		// eslint-disable-next-line no-console
		console.log("WS", message.direction, message.content);
	}

	async shutdown() {
		try {
			await this.connector.disconnect();
		} catch (err) {
			if (!(err instanceof lib.SessionLost)) {
				throw err;
			}
		}
	}
}
