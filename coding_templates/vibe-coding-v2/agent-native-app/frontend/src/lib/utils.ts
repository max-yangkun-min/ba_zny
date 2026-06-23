import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}

export function fetcher<T>(url: string): Promise<T> {
    return fetch(url)
        .then(async (res) => {
            if (!res.ok) {
                throw new Error(`HTTP error! status: ${res.status}`);
            }

            const text = await res.text();

            // Check if response is empty
            if (!text.trim()) {
                throw new Error('Empty response from server');
            }

            try {
                return JSON.parse(text);
            } catch (parseError) {
                throw new Error(`Invalid JSON response: ${parseError instanceof Error ? parseError.message : 'Unknown parsing error'}`);
            }
        });
}
