const sipButton = document.querySelector<HTMLButtonElement>('#sip-button');
const sipCount = document.querySelector<HTMLOutputElement>('#sip-count');

if (sipButton && sipCount) {
  let count: number = 0;

  sipButton.addEventListener('click', () => {
    count += 1;
    sipCount.value = `Глотков: ${count}`;
  });
}
