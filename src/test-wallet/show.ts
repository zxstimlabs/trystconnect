import { describeDapp, type PairingRequest, type Session, type WaitingRequest } from '../wallet'
import { connectAnvil } from './chain'
import { chainName, describePairing, describeRequest, type Shown } from './describe'

// What the terminal wallet prints, line by line.

const row = (name: string, value: string) => `  ${name.padEnd(10)}${value}`
const seconds = (until: number) => `${Math.max(0, Math.round((until - Date.now()) / 1000))} seconds from now`

const lines = ({ title, rows }: Shown, expiresAt: number): string[] => [
  title,
  ...rows.flatMap(({ name, value }) => value.split('\n').map((line, i) => (name ? row(i ? '' : name, line) : `    ${line}`))),
  row('Expires', seconds(expiresAt)),
]

export const showPairing = (request: PairingRequest, account: string): string[] => lines(describePairing(request, account), request.expiresAt)

export const showRequest = async (request: WaitingRequest, rpc: string): Promise<string[]> => lines(await describeRequest(request, (chain) => connectAnvil(rpc, chain)), request.expiresAt)

export const showSession = (s: Session): string => `${describeDapp(s.dapp).title}, ${s.accounts.join(', ')}, ${s.chains.map(chainName).join(', ')}${!s.confirmed ? ' (not connected yet: waiting for the dapp to confirm)' : s.digits ? ` (digits to type in the dapp: ${s.digits})` : ''}`
