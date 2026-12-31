export const TEMP_DIR = '.file-sharing-tmp';

const reservedDevice = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]) *(?:\.|$)/i;

export function validFilename(name: string): boolean {
  return typeof name === 'string'
    && name.length > 0 && name.length <= 255
    && name.isWellFormed()
    && !/[<>:"/\\|?*\x00-\x1f]/.test(name)
    && !/[. ]$/.test(name)
    && !reservedDevice.test(name)
    && name.toLowerCase() !== TEMP_DIR;
}
