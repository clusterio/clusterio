export interface BuildArgs {
	factorioVersion?: string;
	dependencies?: string[];
	modName?: string;
	clean?: boolean;
	pack?: boolean;
	build?: boolean;
	outputDir: string;
	sourceDir: string;
}
export function build(args: BuildArgs): Promise<void>;
