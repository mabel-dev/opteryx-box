/**
 * CardElement helps in creating and managing UI cards.


// Usage example
const containerElement = document.getElementById('containerID');
const card = new CardElement({
    title: 'Sample Card',
    severity: 'high'  // Optional, will default to 'information' if not specified
}, containerElement);

card.draw({
    body: [
        { type: 'values', data: [{ key: 'Age', value: 30 }, { key: 'Gender', value: 'Male' }] },
        { type: 'separator' },
        { type: 'text', data: 'Additional text here' },
        { type: 'image', data: 'path/to/image.png' },
        { type: 'link', target: 'https://www.example.com', text: 'Visit Example' },
        { type: 'badges', data: ['New', 'Featured'] }
    ]
});

 
 */
class CardElement {
    /**
     * Creates a new CardElement.
     * @param {Object} config - Configuration options for the card.
     * @param {HTMLElement} containerElement - The HTML element where the card will be drawn.
     */
    constructor(config, containerElement) {
        this.title = config.title;
        this.icon = config.icon || null;
        this.severity = config.severity || 'information';
        this.container = containerElement;
    }

    /**
     * Renders a card body item based on its type.
     * @param {Object|String} item - The item to be rendered in the card body.
     * @return {String} - HTML string representing the item.
     */
    renderBodyItem(item) {
        const wrapper = document.createElement('div');
        switch (item.type) {
            case 'values': {
                wrapper.classList.add('values');
                const pairs = item.data || [];
                pairs.forEach((pair, idx) => {
                    const key = document.createElement('span');
                    key.className = 'key';
                    key.textContent = pair.key;
                    const separator = document.createTextNode(': ');
                    const value = document.createElement('span');
                    value.className = 'value';
                    value.textContent = pair.value;
                    wrapper.appendChild(key);
                    wrapper.appendChild(separator);
                    wrapper.appendChild(value);
                    if (idx < pairs.length - 1) wrapper.appendChild(document.createTextNode(', '));
                });
                return wrapper;
            }
            case 'separator':
                return document.createElement('hr');
            case 'text': {
                const p = document.createElement('p');
                p.textContent = String(item.data);
                return p;
            }
            case 'image': {
                const img = document.createElement('img');
                img.src = item.data;
                img.alt = item.alt || 'Card image';
                return img;
            }
            case 'link': {
                const a = document.createElement('a');
                a.href = item.target;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = item.text;
                return a;
            }
            case 'badges': {
                wrapper.classList.add('badges');
                (item.data || []).forEach((badge) => {
                    const span = document.createElement('span');
                    span.className = 'badge bg-primary';
                    span.textContent = badge;
                    wrapper.appendChild(span);
                    wrapper.appendChild(document.createTextNode(' '));
                });
                return wrapper;
            }
            default:
                return document.createElement('div');
        }
    }

    /**
     * Draws a card on the UI.
     * @param {Object} data - Data to populate the card.
     */
    draw(data) {
        const wrapperElement = document.createElement('div');
        const headerElement = document.createElement('h2');
        if (this.icon) {
            const img = document.createElement('img');
            img.src = this.icon;
            img.alt = `${this.title} icon`;
            img.className = 'card-icon';
            headerElement.appendChild(img);
            headerElement.appendChild(document.createTextNode(' '));
        }
        headerElement.appendChild(document.createTextNode(this.title));
        wrapperElement.appendChild(headerElement);

        const cardElement = document.createElement('div');
        cardElement.className = `card card-${this.severity}`;

        const bodyElement = document.createElement('div');
        bodyElement.className = 'card-body';

        if (Array.isArray(data.body)) {
            data.body.forEach((item) => {
                const node = this.renderBodyItem(item);
                if (node) bodyElement.appendChild(node);
            });
        }

        cardElement.appendChild(bodyElement);
        wrapperElement.appendChild(cardElement);

        this.container.appendChild(wrapperElement);
    }

    /**
     * Clear the card's contents from the container
     */
    clear() {
        while (this.container.firstChild) this.container.removeChild(this.container.firstChild);
    }

    /**
     * Update the card content by clearing and re-drawing
     */
    update(data) {
        this.clear();
        this.draw(data);
    }
}

