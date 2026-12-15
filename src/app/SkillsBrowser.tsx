// /skills: browse the catalog, see what each skill does and whether its
// instructions are loaded, and pick one to run.

import {Box, Text, useInput} from 'ink';
import {useEffect, useState} from 'react';
import {shortPath, skillResources, type Skill} from '../skills.js';
import {hex, sym} from '../theme.js';

export function SkillsBrowser({
	skills,
	active,
	root,
	columns,
	onPick,
	onClose,
}: {
	skills: Skill[];
	active: string[];
	root: string;
	columns: number;
	onPick: (name: string) => void;
	onClose: () => void;
}) {
	const [index, setIndex] = useState(0);
	const [resources, setResources] = useState<Record<string, number>>({});
	useEffect(() => {
		void Promise.all(
			skills.map(async skill => [
				skill.name,
				(await skillResources(skill).catch(() => [])).length,
			]),
		).then(entries => setResources(Object.fromEntries(entries)));
	}, [skills]);

	useInput((input, key) => {
		const n = skills.length;
		if (key.escape || (key.ctrl && input === 'c') || input === 'q')
			onClose();
		else if (!n) return;
		else if (key.upArrow || input === 'k') setIndex(i => (i - 1 + n) % n);
		else if (key.downArrow || input === 'j') setIndex(i => (i + 1) % n);
		else if (key.return || key.tab) onPick(skills[index]!.name);
	});

	const width = Math.min(columns - 1, 100);
	const skill = skills[index];
	const nameWidth = Math.max(...skills.map(s => s.name.length), 8) + 4;
	return (
		<Box flexDirection="column" marginTop={1}>
			<Box
				flexDirection="column"
				borderStyle="round"
				borderColor={hex.accent}
				paddingX={1}
				width={width}
			>
				<Text>
					<Text bold color={hex.accent}>
						Skills
					</Text>
					<Text color={hex.faint}>
						{'  '}
						{active.length} of {skills.length} loaded · Claude
						always sees the names and descriptions
					</Text>
				</Text>
				{skills.length === 0 ? (
					<Text color={hex.muted}>
						No skills found in .skills/, .agents/skills/ or
						~/.agents/skills/.
					</Text>
				) : (
					<Box flexDirection="column" marginTop={1}>
						{skills.map((s, i) => {
							const focus = i === index;
							const loaded = active.includes(s.name);
							return (
								<Box key={s.name}>
									<Text color={hex.accent} bold>
										{focus ? sym.pointer : ' '}{' '}
									</Text>
									<Text color={loaded ? hex.mint : hex.faint}>
										{loaded ? sym.on : sym.off}{' '}
									</Text>
									<Box width={nameWidth} flexShrink={0}>
										<Text
											bold={focus}
											color={
												focus
													? hex.accent
													: loaded
														? hex.mint
														: hex.white
											}
										>
											{s.name}
										</Text>
									</Box>
									<Box width={10} flexShrink={0}>
										<Text color={hex.faint}>{s.scope}</Text>
									</Box>
									<Text color={loaded ? hex.mint : hex.faint}>
										{loaded ? 'in context' : 'on disk'}
									</Text>
								</Box>
							);
						})}
					</Box>
				)}
				{skill && (
					<Box
						flexDirection="column"
						marginTop={1}
						borderStyle="single"
						borderColor={hex.faint}
						borderLeft={false}
						borderRight={false}
						borderBottom={false}
						paddingTop={0}
					>
						<Text color={hex.white}>{skill.description}</Text>
						<Text color={hex.faint} wrap="truncate-start">
							{shortPath(skill.location, root)}
							{resources[skill.name] !== undefined
								? `  ·  ${resources[skill.name]} supporting ${resources[skill.name] === 1 ? 'file' : 'files'}`
								: ''}
						</Text>
					</Box>
				)}
			</Box>
			<Text color={hex.faint}>
				{'  '}↑↓ choose · ⏎ use it · esc close
			</Text>
		</Box>
	);
}
